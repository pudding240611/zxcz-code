// @effect-diagnostics nodeBuiltinImport:off -- AsyncLocalStorage carries per-turn nonce across Promise boundaries without modifying RemoteBinding.
import * as NodeAsyncHooks from "node:async_hooks";

import type { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export const UNTRUSTED_DATA_TAG = "zxcz_untrusted_data";

const UNTRUSTED_REMOTE_CONTENT_TOOLS: ReadonlySet<string> = new Set([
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
const MAX_TURNS_PER_THREAD = 8;
const MAX_RECORDED_TOOLS_PER_TURN = 32;
const MAX_ANCESTOR_WALK_DEPTH = 16;
const DEFAULT_TURN_KEY = "default";
const NONCE_HEX_PATTERN = /^[0-9a-f]{16}$/;

const activeTurnNonceStorage = new NodeAsyncHooks.AsyncLocalStorage<string>();

export function runWithTurnNonce<T>(nonce: string, fn: () => T): T {
  return activeTurnNonceStorage.run(nonce, fn);
}

export function getActiveTurnNonce(): string | undefined {
  return activeTurnNonceStorage.getStore();
}

interface TurnKeyRunLike {
  readonly id: string;
  readonly userMessageId?: string | null | undefined;
  readonly quotaFailoverOfRunId?: string | null | undefined;
  readonly usageLimitContinuationOfRunId?: string | null | undefined;
  readonly restartContinuationOfRunId?: string | null | undefined;
}

export interface TurnKeyMessageLike {
  readonly id: string;
  readonly role?: string | undefined;
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
  readonly senderThreadId?: string | null | undefined;
  readonly linkedSender?: unknown;
  readonly notification?: unknown;
  readonly delegatedCompletion?: unknown;
  readonly scheduledTaskId?: string | null | undefined;
}

/** Returns true only for messages authored directly by a human user, never agent/MCP/system turns. */
export function isExplicitHumanUserMessage(message: TurnKeyMessageLike | undefined): boolean {
  if (message === undefined) return false;
  if (message.role !== "user") return false;
  if (message.createdBy === "agent" || message.createdBy === "system") return false;
  if (message.creationSource === "mcp" || message.creationSource === "scheduled_task") return false;
  if (message.senderThreadId !== undefined && message.senderThreadId !== null) return false;
  if (message.linkedSender !== undefined && message.linkedSender !== null) return false;
  if (message.notification !== undefined && message.notification !== null) return false;
  if (message.delegatedCompletion !== undefined && message.delegatedCompletion !== null) {
    return false;
  }
  if (message.scheduledTaskId !== undefined && message.scheduledTaskId !== null) return false;
  return true;
}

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
  for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth += 1) {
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

interface TurnKeyThreadReader<E> {
  readonly getThreadRecords: (
    threadId: ThreadId,
    fields: ReadonlyArray<"runs" | "messages">,
    filter?: {
      readonly runIds?: ReadonlyArray<RunId>;
      readonly messageIds?: ReadonlyArray<MessageId>;
      readonly messageRoles?: ReadonlyArray<"user" | "assistant" | "system">;
      readonly turnItemTypes?: ReadonlyArray<never>;
    },
  ) => Effect.Effect<
    {
      readonly runs?: ReadonlyArray<TurnKeyRunLike>;
      readonly messages?: ReadonlyArray<TurnKeyMessageLike>;
    },
    E
  >;
}

type ResolvedTurnAttribution =
  | {
      readonly ok: true;
      readonly turnKey: string;
      readonly isHumanOrigin: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "no_active_run" | "lookup_failed";
    };

/**
 * Shared bounded ancestor-run + message-origin resolver used identically by both
 * `McpHttpServer` (taint recording) and `OrchestratorMcpService` (taint checks).
 */
export function resolveTurnAttributionEffect<E>(
  reader: TurnKeyThreadReader<E>,
  threadId: ThreadId,
  activeRun: TurnKeyRunLike | undefined,
  knownRuns: ReadonlyArray<TurnKeyRunLike> = [],
): Effect.Effect<ResolvedTurnAttribution> {
  if (activeRun === undefined) {
    return Effect.succeed({ ok: false, reason: "no_active_run" });
  }
  return Effect.gen(function* () {
    const byId = new Map<string, TurnKeyRunLike>();
    for (const run of knownRuns) byId.set(run.id, run);
    byId.set(activeRun.id, activeRun);

    const visited = new Set<string>([activeRun.id]);
    let origin = activeRun;
    for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth += 1) {
      const parentId =
        origin.quotaFailoverOfRunId ??
        origin.usageLimitContinuationOfRunId ??
        origin.restartContinuationOfRunId;
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      let parent = byId.get(parentId);
      if (parent === undefined) {
        const fetched = yield* reader
          .getThreadRecords(threadId, ["runs"], {
            runIds: [parentId as RunId],
            messageRoles: [],
            turnItemTypes: [],
          })
          .pipe(Effect.result);
        if (fetched._tag === "Failure") {
          return { ok: false, reason: "lookup_failed" } as const;
        }
        parent = fetched.success.runs?.find((candidate) => candidate.id === parentId);
        if (parent === undefined) {
          return { ok: true, turnKey: parentId, isHumanOrigin: false } as const;
        }
        byId.set(parent.id, parent);
      }
      origin = parent;
    }

    const userMessageId =
      origin.userMessageId && origin.userMessageId.length > 0 ? origin.userMessageId : undefined;
    if (userMessageId === undefined) {
      return { ok: true, turnKey: origin.id, isHumanOrigin: false } as const;
    }

    const msgResult = yield* reader
      .getThreadRecords(threadId, ["messages"], {
        messageIds: [userMessageId as MessageId],
        turnItemTypes: [],
      })
      .pipe(Effect.result);
    if (msgResult._tag === "Failure") {
      return { ok: false, reason: "lookup_failed" } as const;
    }
    const originMessage = msgResult.success.messages?.find(
      (candidate) => candidate.id === userMessageId,
    );
    return {
      ok: true,
      turnKey: userMessageId,
      isHumanOrigin: isExplicitHumanUserMessage(originMessage),
    } as const;
  });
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

export function escapeUntrustedDataTags(text: string): string {
  return text.replace(/<(\s*\/?\s*zxcz_untrusted_data\b)/gi, "&lt;$1");
}

export function wrapUntrustedRemoteText(text: string, toolName: string, nonce: string): string {
  const safeNonce = NONCE_HEX_PATTERN.test(nonce) ? nonce : generateUntrustedDataNonce();
  const safeTool = sanitizeToolAttr(toolName);
  return `<${UNTRUSTED_DATA_TAG} tool="${safeTool}" nonce="${safeNonce}">${escapeUntrustedDataTags(text)}</${UNTRUSTED_DATA_TAG}>`;
}

interface TurnTaintState {
  readonly threadId: string;
  readonly turnKey: string;
  readonly taintedByRemoteData: boolean;
  readonly taintNonce: string;
  readonly taintedTools: ReadonlyArray<string>;
  readonly taintedAtMs: number | null;
  readonly taintCount: number;
}

type RecordTaintResult =
  | { readonly ok: true; readonly state: TurnTaintState }
  | { readonly ok: false; readonly reason: "capacity_exhausted" };

interface TurnTaintGuardShape {
  readonly recordRemoteToolRead: (
    threadId: string,
    turnKey: string | undefined,
    toolName: string,
    options?: { readonly forceTaint?: boolean | undefined },
  ) => RecordTaintResult;
  readonly markThreadConservativelyTainted: (
    threadId: string,
    toolName: string,
  ) => RecordTaintResult;
  readonly propagateAgentSendTaint: (
    targetThreadId: string,
    targetTurnKey: string,
    sourceThreadId: string,
  ) => RecordTaintResult;
  readonly getOrCreateTurnNonce: (threadId: string, turnKey?: string) => string;
  readonly getState: (
    threadId: string,
    turnKey?: string,
    options?: { readonly isHumanOrigin?: boolean | undefined },
  ) => TurnTaintState | undefined;
  readonly isTainted: (
    threadId: string,
    turnKey?: string,
    options?: { readonly isHumanOrigin?: boolean | undefined },
  ) => boolean;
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
  conservativeTaint: MutableTurnTaintEntry | null;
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

/** Monotonic in-memory per-turn taint tracker; pins tainted threads and fails closed at capacity. */
export function createTurnTaintGuard(options?: {
  readonly maxTrackedThreads?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly generateNonce?: (() => string) | undefined;
}): TurnTaintGuardShape {
  const maxThreads = Math.max(1, options?.maxTrackedThreads ?? MAX_TRACKED_THREADS);
  const now = options?.now ?? Date.now;
  const nextNonce = options?.generateNonce ?? generateUntrustedDataNonce;
  const buckets = new Map<string, ThreadTurnBucket>();

  const isBucketTainted = (bucket: ThreadTurnBucket): boolean => {
    if (bucket.conservativeTaint?.taintedByRemoteData === true) return true;
    for (const entry of bucket.turns.values()) {
      if (entry.taintedByRemoteData) return true;
    }
    return false;
  };

  const makeRoomForNewThread = (excludeThreadId: string): boolean => {
    while (buckets.size >= maxThreads) {
      let victimKey: string | undefined;
      for (const [key, bucket] of buckets) {
        if (key === excludeThreadId) continue;
        if (!isBucketTainted(bucket)) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        // All tracked threads hold active taint; fail closed instead of dropping taint.
        return false;
      }
      buckets.delete(victimKey);
    }
    return true;
  };

  const ensureBucket = (threadId: string, initialTurnKey: string): ThreadTurnBucket | undefined => {
    let bucket = buckets.get(threadId);
    if (bucket !== undefined) {
      buckets.delete(threadId);
      buckets.set(threadId, bucket);
      return bucket;
    }
    if (!makeRoomForNewThread(threadId)) {
      return undefined;
    }
    bucket = { latestTurnKey: initialTurnKey, conservativeTaint: null, turns: new Map() };
    buckets.set(threadId, bucket);
    return bucket;
  };

  const ensureTurnEntry = (
    bucket: ThreadTurnBucket,
    threadId: string,
    turnKey: string,
  ): MutableTurnTaintEntry => {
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
      let oldestTurn: string | undefined;
      for (const [candidateKey, candidateEntry] of bucket.turns) {
        if (candidateKey === turnKey) continue;
        if (!candidateEntry.taintedByRemoteData) {
          oldestTurn = candidateKey;
          break;
        }
      }
      if (oldestTurn === undefined) {
        for (const candidateKey of bucket.turns.keys()) {
          if (candidateKey !== turnKey) {
            oldestTurn = candidateKey;
            break;
          }
        }
      }
      if (oldestTurn === undefined) break;
      bucket.turns.delete(oldestTurn);
    }
    return fresh;
  };

  const applyTaint = (entry: MutableTurnTaintEntry, toolLabel: string) => {
    entry.taintedByRemoteData = true;
    entry.taintCount += 1;
    entry.taintedAtMs = now();
    if (
      !entry.taintedTools.includes(toolLabel) &&
      entry.taintedTools.length < MAX_RECORDED_TOOLS_PER_TURN
    ) {
      entry.taintedTools.push(toolLabel);
    }
  };

  const getMatchingEntry = (
    threadId: string,
    turnKey: string | undefined,
    queryOptions?: { readonly isHumanOrigin?: boolean | undefined },
  ): MutableTurnTaintEntry | undefined => {
    const bucket = buckets.get(threadId);
    if (bucket === undefined) return undefined;
    if (bucket.conservativeTaint?.taintedByRemoteData === true) {
      return bucket.conservativeTaint;
    }
    if (turnKey === undefined || turnKey.length === 0) {
      return bucket.turns.get(bucket.latestTurnKey);
    }
    const exact = bucket.turns.get(turnKey);
    if (exact !== undefined) return exact;
    // Non-human turns (agent thread_send, system/auto continuations) cannot launder prior thread taint.
    if (queryOptions?.isHumanOrigin === false) {
      const latest = bucket.turns.get(bucket.latestTurnKey);
      if (latest?.taintedByRemoteData === true) return latest;
    }
    return undefined;
  };

  return {
    recordRemoteToolRead(threadId, turnKey, toolName, recordOptions) {
      const normalizedKey = normalizeTurnKey(turnKey);
      const bucket = ensureBucket(threadId, normalizedKey);
      if (bucket === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      const entry = ensureTurnEntry(bucket, threadId, normalizedKey);
      if (recordOptions?.forceTaint === true || isUntrustedRemoteContentTool(toolName)) {
        applyTaint(entry, toolName);
      }
      return { ok: true, state: snapshotEntry(entry) };
    },
    markThreadConservativelyTainted(threadId, toolName) {
      const bucket = ensureBucket(threadId, DEFAULT_TURN_KEY);
      if (bucket === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      if (bucket.conservativeTaint === null) {
        bucket.conservativeTaint = {
          threadId,
          turnKey: DEFAULT_TURN_KEY,
          taintedByRemoteData: false,
          taintNonce: nextNonce(),
          taintedTools: [],
          taintedAtMs: null,
          taintCount: 0,
        };
      }
      applyTaint(bucket.conservativeTaint, toolName);
      return { ok: true, state: snapshotEntry(bucket.conservativeTaint) };
    },
    propagateAgentSendTaint(targetThreadId, targetTurnKey, sourceThreadId) {
      const normalizedKey = normalizeTurnKey(targetTurnKey);
      const bucket = ensureBucket(targetThreadId, normalizedKey);
      if (bucket === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      const entry = ensureTurnEntry(bucket, targetThreadId, normalizedKey);
      applyTaint(entry, `thread_send:${sourceThreadId}`);
      return { ok: true, state: snapshotEntry(entry) };
    },
    getOrCreateTurnNonce(threadId, turnKey) {
      const normalizedKey = normalizeTurnKey(turnKey);
      const bucket = ensureBucket(threadId, normalizedKey);
      if (bucket === undefined) {
        return nextNonce();
      }
      return ensureTurnEntry(bucket, threadId, normalizedKey).taintNonce;
    },
    getState(threadId, turnKey, queryOptions) {
      const existing = getMatchingEntry(threadId, turnKey, queryOptions);
      return existing === undefined ? undefined : snapshotEntry(existing);
    },
    isTainted(threadId, turnKey, queryOptions) {
      return getMatchingEntry(threadId, turnKey, queryOptions)?.taintedByRemoteData === true;
    },
    resetTurn(threadId, nextTurnKey) {
      if (nextTurnKey === undefined || nextTurnKey.length === 0) {
        buckets.delete(threadId);
        return;
      }
      const existing = buckets.get(threadId);
      if (existing === undefined && !makeRoomForNewThread(threadId)) {
        return;
      }
      const bucket: ThreadTurnBucket = {
        latestTurnKey: nextTurnKey,
        conservativeTaint: null,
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
