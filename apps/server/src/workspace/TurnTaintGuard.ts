import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export const UNTRUSTED_DATA_TAG = "zxcz_untrusted_data";

/**
 * Remote tools whose outputs (including `isError: true` error payloads) can carry
 * attacker-controlled repository or command data and therefore require nonce
 * delimiting and turn-level taint tracking as defense in depth.
 */
export const UNTRUSTED_REMOTE_CONTENT_TOOLS: ReadonlySet<string> = new Set([
  "read_files",
  "run_shell",
  "run_process",
  "read_git_blob",
  "review_changes",
  "read_workspace_changes",
  "search_project_texts",
  "list_project_files",
  "read_project_overview",
  "get_git_status",
  "observe_jobs",
]);

export const HIGH_RISK_TAINT_SECRET_WARNING =
  "[HIGH RISK: This turn has read untrusted remote workspace output. Verify this secret request carefully before approving.]";

const MAX_TRACKED_THREADS = 4096;
const MAX_TURNS_PER_THREAD = 4;
const MAX_RECORDED_TOOLS_PER_TURN = 32;
const DEFAULT_TURN_KEY = "default";
const NONCE_HEX_PATTERN = /^[0-9a-f]{16}$/;

export interface TurnKeyRunLike {
  readonly id: string;
  readonly userMessageId?: string | null | undefined;
  readonly quotaFailoverOfRunId?: string | null | undefined;
  readonly usageLimitContinuationOfRunId?: string | null | undefined;
  readonly restartContinuationOfRunId?: string | null | undefined;
}

/**
 * Resolves a stable turn key tied to the originating explicit user message.
 * Automatic continuation runs (quota failover, usage-limit resume, or restart
 * continuation) walk back to their originating run so they inherit its taint
 * instead of clearing it without an explicit user turn.
 */
export function resolveExplicitUserTurnKey(
  runs: ReadonlyArray<TurnKeyRunLike>,
  activeRun: TurnKeyRunLike | undefined,
): string | undefined {
  if (activeRun === undefined) return undefined;
  const byId = new Map<string, TurnKeyRunLike>();
  for (const run of runs) {
    byId.set(run.id, run);
  }
  const visited = new Set<string>([activeRun.id]);
  let origin = activeRun;
  while (true) {
    const parentId =
      origin.quotaFailoverOfRunId ??
      origin.usageLimitContinuationOfRunId ??
      origin.restartContinuationOfRunId;
    if (!parentId || visited.has(parentId)) break;
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (parent === undefined) {
      return parentId;
    }
    origin = parent;
  }
  return origin.userMessageId && origin.userMessageId.length > 0 ? origin.userMessageId : origin.id;
}

export function isUntrustedRemoteContentTool(toolName: string): boolean {
  return UNTRUSTED_REMOTE_CONTENT_TOOLS.has(toolName);
}

export function generateUntrustedDataNonce(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex");
}

function sanitizeToolAttr(toolName: string): string {
  return toolName.replace(/[^A-Za-z0-9_.:/-]/g, "_");
}

/**
 * Escape any literal opening or closing `<zxcz_untrusted_data...>` tags inside
 * untrusted payload text so attacker-controlled output cannot forge a closing
 * delimiter and break out of the nonce-delimited envelope.
 */
export function escapeUntrustedDataTags(text: string): string {
  return text.replace(/<(\s*\/?\s*zxcz_untrusted_data\b)/gi, "&lt;$1");
}

export function wrapUntrustedRemoteText(text: string, toolName: string, nonce: string): string {
  const safeNonce = NONCE_HEX_PATTERN.test(nonce) ? nonce : generateUntrustedDataNonce();
  const safeTool = sanitizeToolAttr(toolName);
  return `<${UNTRUSTED_DATA_TAG} tool="${safeTool}" nonce="${safeNonce}">${escapeUntrustedDataTags(text)}</${UNTRUSTED_DATA_TAG}>`;
}

export interface TurnTaintState {
  readonly threadId: string;
  readonly turnKey: string;
  readonly taintedByRemoteData: boolean;
  readonly taintNonce: string;
  readonly taintedTools: ReadonlyArray<string>;
  readonly taintedAtMs: number | null;
  readonly taintCount: number;
}

export interface TurnTaintGuardShape {
  readonly recordRemoteToolRead: (
    threadId: string,
    turnKey: string | undefined,
    toolName: string,
    options?: { readonly forceTaint?: boolean | undefined },
  ) => TurnTaintState;
  readonly getOrCreateTurnNonce: (threadId: string, turnKey?: string) => string;
  readonly getState: (threadId: string, turnKey?: string) => TurnTaintState | undefined;
  readonly isTainted: (threadId: string, turnKey?: string) => boolean;
  readonly resetTurn: (threadId: string, nextTurnKey?: string) => void;
  readonly clearThread: (threadId: string) => void;
}

interface MutableTurnTaintEntry {
  threadId: string;
  turnKey: string;
  taintedByRemoteData: boolean;
  taintNonce: string;
  taintedTools: Array<string>;
  taintedAtMs: number | null;
  taintCount: number;
}

interface ThreadTurnBucket {
  latestTurnKey: string;
  readonly turns: Map<string, MutableTurnTaintEntry>;
}

function snapshotEntry(entry: MutableTurnTaintEntry): TurnTaintState {
  return {
    threadId: entry.threadId,
    turnKey: entry.turnKey,
    taintedByRemoteData: entry.taintedByRemoteData,
    taintNonce: entry.taintNonce,
    taintedTools: [...entry.taintedTools],
    taintedAtMs: entry.taintedAtMs,
    taintCount: entry.taintCount,
  };
}

function normalizeTurnKey(turnKey: string | undefined): string {
  return turnKey !== undefined && turnKey.length > 0 ? turnKey : DEFAULT_TURN_KEY;
}

/** Monotonic in-memory per-turn taint tracker; resets only on a new explicit user turn. */
export function createTurnTaintGuard(options?: {
  readonly maxTrackedThreads?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly generateNonce?: (() => string) | undefined;
}): TurnTaintGuardShape {
  const maxThreads = Math.max(1, options?.maxTrackedThreads ?? MAX_TRACKED_THREADS);
  const now = options?.now ?? Date.now;
  const nextNonce = options?.generateNonce ?? generateUntrustedDataNonce;
  const buckets = new Map<string, ThreadTurnBucket>();

  const isBucketTainted = (bucket: ThreadTurnBucket): boolean =>
    bucket.turns.get(bucket.latestTurnKey)?.taintedByRemoteData === true;

  const evictIfNeeded = () => {
    while (buckets.size > maxThreads) {
      // Prefer evicting the oldest untainted thread so active tainted turns are preserved.
      let victimKey: string | undefined;
      for (const [key, bucket] of buckets) {
        if (!isBucketTainted(bucket)) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        victimKey = buckets.keys().next().value;
      }
      if (victimKey === undefined) break;
      buckets.delete(victimKey);
    }
  };

  const ensureEntry = (threadId: string, turnKey: string): MutableTurnTaintEntry => {
    let bucket = buckets.get(threadId);
    if (bucket === undefined) {
      bucket = { latestTurnKey: turnKey, turns: new Map() };
      buckets.set(threadId, bucket);
      evictIfNeeded();
    } else {
      // Refresh thread recency in the bounded map.
      buckets.delete(threadId);
      buckets.set(threadId, bucket);
    }

    const existing = bucket.turns.get(turnKey);
    if (existing !== undefined) {
      bucket.latestTurnKey = turnKey;
      bucket.turns.delete(turnKey);
      bucket.turns.set(turnKey, existing);
      return existing;
    }

    const fresh: MutableTurnTaintEntry = {
      threadId,
      turnKey,
      taintedByRemoteData: false,
      taintNonce: nextNonce(),
      taintedTools: [],
      taintedAtMs: null,
      taintCount: 0,
    };
    bucket.latestTurnKey = turnKey;
    bucket.turns.set(turnKey, fresh);
    while (bucket.turns.size > MAX_TURNS_PER_THREAD) {
      const oldestTurn = bucket.turns.keys().next().value;
      if (oldestTurn === undefined) break;
      bucket.turns.delete(oldestTurn);
    }
    return fresh;
  };

  const getMatchingEntry = (
    threadId: string,
    turnKey: string | undefined,
  ): MutableTurnTaintEntry | undefined => {
    const bucket = buckets.get(threadId);
    if (bucket === undefined) return undefined;
    if (turnKey === undefined || turnKey.length === 0) {
      return bucket.turns.get(bucket.latestTurnKey);
    }
    return bucket.turns.get(turnKey);
  };

  return {
    recordRemoteToolRead(threadId, turnKey, toolName, recordOptions) {
      const normalizedKey = normalizeTurnKey(turnKey);
      const entry = ensureEntry(threadId, normalizedKey);
      if (recordOptions?.forceTaint === true || isUntrustedRemoteContentTool(toolName)) {
        entry.taintedByRemoteData = true;
        entry.taintCount += 1;
        entry.taintedAtMs = now();
        if (
          !entry.taintedTools.includes(toolName) &&
          entry.taintedTools.length < MAX_RECORDED_TOOLS_PER_TURN
        ) {
          entry.taintedTools.push(toolName);
        }
      }
      return snapshotEntry(entry);
    },
    getOrCreateTurnNonce(threadId, turnKey) {
      const entry = ensureEntry(threadId, normalizeTurnKey(turnKey));
      return entry.taintNonce;
    },
    getState(threadId, turnKey) {
      const existing = getMatchingEntry(threadId, turnKey);
      return existing === undefined ? undefined : snapshotEntry(existing);
    },
    isTainted(threadId, turnKey) {
      return getMatchingEntry(threadId, turnKey)?.taintedByRemoteData === true;
    },
    resetTurn(threadId, nextTurnKey) {
      if (nextTurnKey === undefined || nextTurnKey.length === 0) {
        buckets.delete(threadId);
        return;
      }
      const bucket: ThreadTurnBucket = {
        latestTurnKey: nextTurnKey,
        turns: new Map([
          [
            nextTurnKey,
            {
              threadId,
              turnKey: nextTurnKey,
              taintedByRemoteData: false,
              taintNonce: nextNonce(),
              taintedTools: [],
              taintedAtMs: null,
              taintCount: 0,
            },
          ],
        ]),
      };
      buckets.delete(threadId);
      buckets.set(threadId, bucket);
      evictIfNeeded();
    },
    clearThread(threadId) {
      buckets.delete(threadId);
    },
  };
}

export class TurnTaintGuard extends Context.Service<TurnTaintGuard, TurnTaintGuardShape>()(
  "t3/workspace/TurnTaintGuard",
) {
  static readonly layer = (guard: TurnTaintGuardShape = createTurnTaintGuard()) =>
    Layer.succeed(TurnTaintGuard, guard);
}

/**
 * Process-scoped default guard shared by `McpHttpServer` and `OrchestratorMcpService`
 * when no explicit `TurnTaintGuard` layer is provided (e.g. default server wiring).
 */
export const defaultTurnTaintGuard: TurnTaintGuardShape = createTurnTaintGuard();
