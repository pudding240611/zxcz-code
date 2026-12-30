// @effect-diagnostics nodeBuiltinImport:off -- AsyncLocalStorage carries per-turn nonce across Promise boundaries without modifying RemoteBinding.
import * as NodeAsyncHooks from "node:async_hooks";

import type { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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
const MAX_QUEUED_AGENT_MESSAGES_PER_THREAD = 64;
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
  readonly createdAt?: string | DateTime.Utc | undefined;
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
  if (message.createdBy !== "user") return false;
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
    if (!parentId) break;
    if (visited.has(parentId)) return undefined;
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (parent === undefined) return undefined;
    origin = parent;
  }
  const remainingParent =
    origin.quotaFailoverOfRunId ??
    origin.usageLimitContinuationOfRunId ??
    origin.restartContinuationOfRunId;
  if (remainingParent) return undefined;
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
      readonly originCreatedAtMs?: number | undefined;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "no_active_run"
        | "lookup_failed"
        | "missing_ancestor"
        | "cycle_detected"
        | "depth_exceeded"
        | "missing_origin_message";
    };

/**
 * Shared bounded ancestor-run + message-origin resolver used identically by both
 * `McpHttpServer` (taint recording) and `OrchestratorMcpService` (taint checks).
 * Fails closed on missing ancestors, cycles, depth exhaustion, or missing origin messages.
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
      if (!parentId) break;
      if (visited.has(parentId)) {
        return { ok: false, reason: "cycle_detected" } as const;
      }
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
          return { ok: false, reason: "missing_ancestor" } as const;
        }
        byId.set(parent.id, parent);
      }
      origin = parent;
    }

    const unresolvedParent =
      origin.quotaFailoverOfRunId ??
      origin.usageLimitContinuationOfRunId ??
      origin.restartContinuationOfRunId;
    if (unresolvedParent) {
      return { ok: false, reason: "depth_exceeded" } as const;
    }

    const userMessageId =
      origin.userMessageId && origin.userMessageId.length > 0 ? origin.userMessageId : undefined;
    if (userMessageId === undefined) {
      return { ok: false, reason: "missing_origin_message" } as const;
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
    if (originMessage === undefined) {
      return { ok: false, reason: "missing_origin_message" } as const;
    }
    const parsedCreatedAt =
      typeof originMessage.createdAt === "string"
        ? Date.parse(originMessage.createdAt)
        : DateTime.isDateTime(originMessage.createdAt)
          ? DateTime.toEpochMillis(originMessage.createdAt)
          : Number.NaN;
    return {
      ok: true,
      turnKey: userMessageId,
      isHumanOrigin: isExplicitHumanUserMessage(originMessage),
      ...(Number.isFinite(parsedCreatedAt) ? { originCreatedAtMs: parsedCreatedAt } : {}),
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

type AcquireTurnNonceResult =
  | { readonly ok: true; readonly nonce: string; readonly release: () => void }
  | { readonly ok: false; readonly reason: "capacity_exhausted" };

type ReserveAgentSendTaintResult =
  | {
      readonly ok: true;
      readonly state: TurnTaintState;
      readonly commit: () => void;
      readonly releaseInFlightPreserveTaint: () => void;
      readonly rollbackBeforeDispatch: () => void;
    }
  | { readonly ok: false; readonly reason: "capacity_exhausted" };

interface TurnTaintQueryOptions {
  readonly isHumanOrigin?: boolean | undefined;
  readonly originCreatedAtMs?: number | undefined;
}

interface TurnTaintGuardShape {
  readonly acquireTurnNonce: (threadId: string, turnKey: string) => AcquireTurnNonceResult;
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
  readonly reserveAgentSendTaint: (
    targetThreadId: string,
    input: {
      readonly messageId: string;
      readonly activeTargetTurnKey?: string | undefined;
      readonly sourceThreadId: string;
    },
  ) => ReserveAgentSendTaintResult;
  readonly getOrCreateTurnNonce: (threadId: string, turnKey?: string) => string;
  readonly getState: (
    threadId: string,
    turnKey?: string,
    options?: TurnTaintQueryOptions,
  ) => TurnTaintState | undefined;
  readonly isTainted: (
    threadId: string,
    turnKey?: string,
    options?: TurnTaintQueryOptions,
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

interface NonceEntry {
  readonly nonce: string;
  inFlightCount: number;
}

interface PendingAgentReservation {
  readonly id: number;
  readonly entry: MutableTurnTaintEntry;
  readonly reservedAtMs: number;
  readonly messageId: string;
  readonly createdMsgEntry: boolean;
  inFlight: boolean;
}

/**
 * Decouples per-turn nonce cache (`nonces`) from monotonic taint state (`taintedTurns`,
 * `inheritedTaint`, `pendingAgentReservations`, `conservativeTaint`) so caching a clean nonce
 * can never mask inherited taint from an agent or continuation turn.
 */
interface ThreadTurnBucket {
  readonly nonces: Map<string, NonceEntry>;
  readonly taintedTurns: Map<string, MutableTurnTaintEntry>;
  readonly pendingQueuedMessages: Map<string, MutableTurnTaintEntry>;
  readonly pendingAgentReservations: Map<number, PendingAgentReservation>;
  inheritedTaint: MutableTurnTaintEntry | null;
  conservativeTaint: MutableTurnTaintEntry | null;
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

/** Monotonic in-memory per-turn taint tracker; pins active/tainted threads and fails closed at capacity. */
export function createTurnTaintGuard(options?: {
  readonly maxTrackedThreads?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly generateNonce?: (() => string) | undefined;
}): TurnTaintGuardShape {
  const maxThreads = Math.max(1, options?.maxTrackedThreads ?? MAX_TRACKED_THREADS);
  const now = options?.now ?? Date.now;
  const nextNonce = options?.generateNonce ?? generateUntrustedDataNonce;
  const buckets = new Map<string, ThreadTurnBucket>();
  let nextReservationId = 1;

  const hasInFlightCalls = (bucket: ThreadTurnBucket): boolean => {
    for (const entry of bucket.nonces.values()) {
      if (entry.inFlightCount > 0) return true;
    }
    for (const reservation of bucket.pendingAgentReservations.values()) {
      if (reservation.inFlight) return true;
    }
    return false;
  };

  const hasProtectedTaint = (bucket: ThreadTurnBucket): boolean =>
    bucket.conservativeTaint !== null ||
    bucket.pendingAgentReservations.size > 0 ||
    bucket.pendingQueuedMessages.size > 0 ||
    bucket.inheritedTaint !== null ||
    bucket.taintedTurns.size > 0;

  const isBucketPinned = (bucket: ThreadTurnBucket): boolean =>
    hasInFlightCalls(bucket) || hasProtectedTaint(bucket);

  const makeRoomForNewThread = (excludeThreadId: string): boolean => {
    while (buckets.size >= maxThreads) {
      let victimKey: string | undefined;
      for (const [key, bucket] of buckets) {
        if (key === excludeThreadId) continue;
        if (!isBucketPinned(bucket)) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        return false;
      }
      buckets.delete(victimKey);
    }
    return true;
  };

  const ensureBucket = (threadId: string): ThreadTurnBucket | undefined => {
    let bucket = buckets.get(threadId);
    if (bucket !== undefined) {
      buckets.delete(threadId);
      buckets.set(threadId, bucket);
      return bucket;
    }
    if (!makeRoomForNewThread(threadId)) {
      return undefined;
    }
    bucket = {
      nonces: new Map(),
      taintedTurns: new Map(),
      pendingQueuedMessages: new Map(),
      pendingAgentReservations: new Map(),
      inheritedTaint: null,
      conservativeTaint: null,
    };
    buckets.set(threadId, bucket);
    return bucket;
  };

  const foldIntoInheritedTaint = (bucket: ThreadTurnBucket, entry: MutableTurnTaintEntry) => {
    if (bucket.inheritedTaint === null) {
      bucket.inheritedTaint = {
        ...entry,
        taintedTools: [...entry.taintedTools],
      };
      return;
    }
    bucket.inheritedTaint.taintedByRemoteData = true;
    bucket.inheritedTaint.taintCount += entry.taintCount;
    bucket.inheritedTaint.taintedAtMs = Math.max(
      bucket.inheritedTaint.taintedAtMs ?? 0,
      entry.taintedAtMs ?? 0,
    );
    for (const tool of entry.taintedTools) {
      if (
        !bucket.inheritedTaint.taintedTools.includes(tool) &&
        bucket.inheritedTaint.taintedTools.length < MAX_RECORDED_TOOLS_PER_TURN
      ) {
        bucket.inheritedTaint.taintedTools.push(tool);
      }
    }
  };

  const ensureNonceEntry = (bucket: ThreadTurnBucket, turnKey: string): NonceEntry | undefined => {
    const existing = bucket.nonces.get(turnKey);
    if (existing !== undefined) {
      bucket.nonces.delete(turnKey);
      bucket.nonces.set(turnKey, existing);
      return existing;
    }
    while (bucket.nonces.size >= MAX_TURNS_PER_THREAD) {
      let evictKey: string | undefined;
      for (const [candidateKey, candidate] of bucket.nonces) {
        if (candidateKey === turnKey) continue;
        if (candidate.inFlightCount === 0 && !bucket.taintedTurns.has(candidateKey)) {
          evictKey = candidateKey;
          break;
        }
      }
      if (evictKey === undefined) {
        for (const [candidateKey, candidate] of bucket.nonces) {
          if (candidateKey === turnKey) continue;
          if (candidate.inFlightCount === 0) {
            const tainted = bucket.taintedTurns.get(candidateKey);
            if (tainted !== undefined) {
              foldIntoInheritedTaint(bucket, tainted);
              bucket.taintedTurns.delete(candidateKey);
            }
            evictKey = candidateKey;
            break;
          }
        }
      }
      if (evictKey === undefined) {
        return undefined;
      }
      bucket.nonces.delete(evictKey);
    }
    const created: NonceEntry = { nonce: nextNonce(), inFlightCount: 0 };
    bucket.nonces.set(turnKey, created);
    return created;
  };

  const ensureTaintedTurnEntry = (
    bucket: ThreadTurnBucket,
    threadId: string,
    turnKey: string,
  ): MutableTurnTaintEntry | undefined => {
    const existing = bucket.taintedTurns.get(turnKey);
    if (existing !== undefined) {
      bucket.taintedTurns.delete(turnKey);
      bucket.taintedTurns.set(turnKey, existing);
      return existing;
    }
    while (bucket.taintedTurns.size >= MAX_TURNS_PER_THREAD) {
      let evictKey: string | undefined;
      for (const [candidateKey] of bucket.taintedTurns) {
        if (candidateKey === turnKey) continue;
        const nonceInfo = bucket.nonces.get(candidateKey);
        if (nonceInfo === undefined || nonceInfo.inFlightCount === 0) {
          evictKey = candidateKey;
          break;
        }
      }
      if (evictKey === undefined) {
        return undefined;
      }
      const evicted = bucket.taintedTurns.get(evictKey);
      if (evicted !== undefined) {
        foldIntoInheritedTaint(bucket, evicted);
      }
      bucket.taintedTurns.delete(evictKey);
    }
    const nonceEntry = ensureNonceEntry(bucket, turnKey);
    if (nonceEntry === undefined) {
      return undefined;
    }
    const created: MutableTurnTaintEntry = {
      threadId,
      turnKey,
      taintedByRemoteData: true,
      taintNonce: nonceEntry.nonce,
      taintedTools: [],
      taintedAtMs: null,
      taintCount: 0,
    };
    bucket.taintedTurns.set(turnKey, created);
    return created;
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

  const latestPendingAgentEntry = (bucket: ThreadTurnBucket): MutableTurnTaintEntry | undefined => {
    let latest: PendingAgentReservation | undefined;
    for (const reservation of bucket.pendingAgentReservations.values()) {
      latest = reservation;
    }
    return latest?.entry;
  };

  const allPendingSupersededByHuman = (
    bucket: ThreadTurnBucket,
    originCreatedAtMs: number | undefined,
  ): boolean => {
    if (originCreatedAtMs === undefined || bucket.pendingAgentReservations.size === 0) {
      return false;
    }
    for (const reservation of bucket.pendingAgentReservations.values()) {
      if (reservation.reservedAtMs >= originCreatedAtMs) {
        return false;
      }
    }
    return true;
  };

  const getMatchingEntry = (
    threadId: string,
    turnKey: string | undefined,
    queryOptions?: TurnTaintQueryOptions,
  ): MutableTurnTaintEntry | undefined => {
    const bucket = buckets.get(threadId);
    if (bucket === undefined) return undefined;
    if (bucket.conservativeTaint !== null) return bucket.conservativeTaint;

    const pendingEntry = latestPendingAgentEntry(bucket);
    if (turnKey === undefined || turnKey.length === 0) {
      return pendingEntry ?? bucket.inheritedTaint ?? undefined;
    }

    const exact = bucket.taintedTurns.get(turnKey);
    if (exact !== undefined) return exact;

    const queued = bucket.pendingQueuedMessages.get(turnKey);
    if (queued !== undefined) {
      // Once observed/consumed by the executing turn, promote into bounded `taintedTurns`
      // when space permits; otherwise keep in `pendingQueuedMessages` so taint is never dropped.
      if (ensureTaintedTurnEntry(bucket, threadId, turnKey) !== undefined) {
        const promoted = bucket.taintedTurns.get(turnKey);
        if (promoted !== undefined) {
          promoted.taintedByRemoteData = true;
          promoted.taintCount = Math.max(promoted.taintCount, queued.taintCount);
          promoted.taintedAtMs = queued.taintedAtMs;
          for (const tool of queued.taintedTools) {
            if (
              !promoted.taintedTools.includes(tool) &&
              promoted.taintedTools.length < MAX_RECORDED_TOOLS_PER_TURN
            ) {
              promoted.taintedTools.push(tool);
            }
          }
          bucket.pendingQueuedMessages.delete(turnKey);
          return promoted;
        }
      }
      return queued;
    }

    if (
      queryOptions?.isHumanOrigin === true &&
      !hasInFlightCalls(bucket) &&
      allPendingSupersededByHuman(bucket, queryOptions.originCreatedAtMs)
    ) {
      // Clear only implicit thread-level inheritance & superseded pending reservations;
      // preserve explicitly registered messageId entries in `taintedTurns` for queued agent turns.
      bucket.pendingAgentReservations.clear();
      bucket.inheritedTaint = null;
      return undefined;
    }

    // Agent-sent taint (`auto`/`steer` merging into a live turn or queued) applies until
    // explicitly cleared by a verified human turn created strictly after the reservation.
    if (pendingEntry !== undefined) {
      return pendingEntry;
    }

    // Non-human turns (agent thread_send, system/auto continuations) inherit prior thread taint;
    // clean nonce cache entries never shadow inherited taint.
    if (queryOptions?.isHumanOrigin === false && bucket.inheritedTaint !== null) {
      return bucket.inheritedTaint;
    }

    // Verified human turn with a new turnKey clears implicit thread-level inheritance once
    // no calls are in flight, while keeping explicit queued messageId taint entries intact.
    if (queryOptions?.isHumanOrigin === true && !hasInFlightCalls(bucket)) {
      bucket.inheritedTaint = null;
    }

    return undefined;
  };

  return {
    acquireTurnNonce(threadId, turnKey) {
      const normalizedKey = normalizeTurnKey(turnKey);
      const bucket = ensureBucket(threadId);
      if (bucket === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      const nonceEntry = ensureNonceEntry(bucket, normalizedKey);
      if (nonceEntry === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      nonceEntry.inFlightCount += 1;
      let released = false;
      return {
        ok: true,
        nonce: nonceEntry.nonce,
        release: () => {
          if (released) return;
          released = true;
          nonceEntry.inFlightCount = Math.max(0, nonceEntry.inFlightCount - 1);
        },
      };
    },
    recordRemoteToolRead(threadId, turnKey, toolName, recordOptions) {
      const normalizedKey = normalizeTurnKey(turnKey);
      const bucket = ensureBucket(threadId);
      if (bucket === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      const nonceEntry = ensureNonceEntry(bucket, normalizedKey);
      if (nonceEntry === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      if (recordOptions?.forceTaint === true || isUntrustedRemoteContentTool(toolName)) {
        const entry = ensureTaintedTurnEntry(bucket, threadId, normalizedKey);
        if (entry === undefined) {
          return { ok: false, reason: "capacity_exhausted" };
        }
        applyTaint(entry, toolName);
        bucket.inheritedTaint = entry;
        return { ok: true, state: snapshotEntry(entry) };
      }
      const existing = bucket.taintedTurns.get(normalizedKey);
      if (existing !== undefined) {
        return { ok: true, state: snapshotEntry(existing) };
      }
      return {
        ok: true,
        state: {
          threadId,
          turnKey: normalizedKey,
          taintedByRemoteData: false,
          taintNonce: nonceEntry.nonce,
          taintedTools: [],
          taintedAtMs: null,
          taintCount: 0,
        },
      };
    },
    markThreadConservativelyTainted(threadId, toolName) {
      const bucket = ensureBucket(threadId);
      if (bucket === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      if (bucket.conservativeTaint === null) {
        bucket.conservativeTaint = {
          threadId,
          turnKey: DEFAULT_TURN_KEY,
          taintedByRemoteData: true,
          taintNonce: nextNonce(),
          taintedTools: [],
          taintedAtMs: null,
          taintCount: 0,
        };
      }
      applyTaint(bucket.conservativeTaint, toolName);
      bucket.inheritedTaint = bucket.conservativeTaint;
      return { ok: true, state: snapshotEntry(bucket.conservativeTaint) };
    },
    reserveAgentSendTaint(targetThreadId, input) {
      const bucket = ensureBucket(targetThreadId);
      if (bucket === undefined) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      if (bucket.pendingAgentReservations.size >= MAX_TURNS_PER_THREAD) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      if (
        !bucket.pendingQueuedMessages.has(input.messageId) &&
        bucket.pendingQueuedMessages.size >= MAX_QUEUED_AGENT_MESSAGES_PER_THREAD
      ) {
        return { ok: false, reason: "capacity_exhausted" };
      }
      const label = `thread_send:${input.sourceThreadId}`;
      const hadQueuedEntry = bucket.pendingQueuedMessages.has(input.messageId);
      const prevInherited = bucket.inheritedTaint;
      let msgEntry = bucket.pendingQueuedMessages.get(input.messageId);
      if (msgEntry === undefined) {
        msgEntry = {
          threadId: targetThreadId,
          turnKey: input.messageId,
          taintedByRemoteData: true,
          taintNonce: nextNonce(),
          taintedTools: [],
          taintedAtMs: null,
          taintCount: 0,
        };
        bucket.pendingQueuedMessages.set(input.messageId, msgEntry);
      }
      applyTaint(msgEntry, label);
      let createdActiveEntry = false;
      const activeKey =
        input.activeTargetTurnKey && input.activeTargetTurnKey.length > 0
          ? input.activeTargetTurnKey
          : undefined;
      if (activeKey !== undefined) {
        createdActiveEntry = !bucket.taintedTurns.has(activeKey);
        const activeEntry = ensureTaintedTurnEntry(bucket, targetThreadId, activeKey);
        if (activeEntry === undefined) {
          if (!hadQueuedEntry) bucket.pendingQueuedMessages.delete(input.messageId);
          return { ok: false, reason: "capacity_exhausted" };
        }
        applyTaint(activeEntry, label);
      }
      const reservationId = nextReservationId++;
      bucket.pendingAgentReservations.set(reservationId, {
        id: reservationId,
        entry: msgEntry,
        reservedAtMs: now(),
        messageId: input.messageId,
        createdMsgEntry: !hadQueuedEntry,
        inFlight: true,
      });
      bucket.inheritedTaint = msgEntry;
      let finalized = false;
      const releaseInFlightPreserveTaint = () => {
        if (finalized) return;
        finalized = true;
        const currentBucket = buckets.get(targetThreadId);
        if (currentBucket === undefined) return;
        const existing = currentBucket.pendingAgentReservations.get(reservationId);
        if (existing !== undefined) {
          existing.inFlight = false;
          // Taint is persisted in `pendingQueuedMessages` (messageId), `taintedTurns`
          // (activeTargetTurnKey), and `inheritedTaint`; release the in-flight slot.
          currentBucket.pendingAgentReservations.delete(reservationId);
        }
      };
      return {
        ok: true,
        state: snapshotEntry(msgEntry),
        commit: releaseInFlightPreserveTaint,
        releaseInFlightPreserveTaint,
        rollbackBeforeDispatch: () => {
          if (finalized) return;
          finalized = true;
          const currentBucket = buckets.get(targetThreadId);
          if (currentBucket === undefined) return;
          const removed = currentBucket.pendingAgentReservations.get(reservationId);
          if (removed === undefined) return;
          removed.inFlight = false;
          currentBucket.pendingAgentReservations.delete(reservationId);
          if (removed.createdMsgEntry && msgEntry.taintCount === 1) {
            currentBucket.pendingQueuedMessages.delete(input.messageId);
          }
          if (activeKey !== undefined && createdActiveEntry) {
            const active = currentBucket.taintedTurns.get(activeKey);
            if (active !== undefined && active.taintCount === 1) {
              currentBucket.taintedTurns.delete(activeKey);
            }
          }
          if (currentBucket.inheritedTaint === msgEntry) {
            currentBucket.inheritedTaint =
              prevInherited ?? latestPendingAgentEntry(currentBucket) ?? null;
          }
        },
      };
    },
    getOrCreateTurnNonce(threadId, turnKey) {
      const normalizedKey = normalizeTurnKey(turnKey);
      const bucket = ensureBucket(threadId);
      if (bucket === undefined) {
        return nextNonce();
      }
      return ensureNonceEntry(bucket, normalizedKey)?.nonce ?? nextNonce();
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
      const freshBucket: ThreadTurnBucket = {
        nonces: new Map([[nextTurnKey, { nonce: nextNonce(), inFlightCount: 0 }]]),
        taintedTurns: new Map(),
        pendingQueuedMessages: new Map(),
        pendingAgentReservations: new Map(),
        inheritedTaint: null,
        conservativeTaint: null,
      };
      buckets.delete(threadId);
      buckets.set(threadId, freshBucket);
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
