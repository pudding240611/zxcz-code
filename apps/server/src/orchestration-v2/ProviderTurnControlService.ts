import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import {
  EventId,
  MessageId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RemoteStopStatus,
  type ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  type RunId,
  ThreadId,
  type TurnItemId,
  withMessageSenderNote,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import * as EventSink from "./EventSink.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

let remoteStopWarningEventSeq = 0;

const yieldToRuntime = Effect.yieldNow.pipe(
  Effect.andThen(
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        }),
    ),
  ),
);

export class ProviderTurnControlError extends Schema.TaggedError<ProviderTurnControlError>()(
  "ProviderTurnControlError",
  {
    threadId: ThreadId,
    operation: Schema.Literals(["interrupt", "restart", "steer"]),
    providerTurnId: ProviderTurnId,
    turnCompleted: Schema.optional(Schema.Boolean),
    steerDeclined: Schema.optional(Schema.Boolean),
    /** The provider never confirmed the stop; Force stop is the way out. */
    unresponsive: Schema.optional(Schema.Boolean),
    /** Persisting the remote stop status failed and must be retried. */
    remoteStopPersistenceFailed: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isProviderTurnControlError = Schema.is(ProviderTurnControlError);

export class RemoteWorkspaceStopError extends Schema.TaggedError<RemoteWorkspaceStopError>()(
  "RemoteWorkspaceStopError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["unconfirmed", "persistence"]),
    needsAttention: Schema.optional(Schema.Boolean),
    unrecoverable: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "unconfirmed"
      ? "Remote runner did not confirm that running jobs stopped."
      : "Failed to persist remote workspace stop state.";
  }
}

export const isRemoteWorkspaceStopError = Schema.is(RemoteWorkspaceStopError);

export type CommittedRemoteWorkspaceStopOutcome =
  | {
      readonly state: "remote_terminal_confirmed";
      readonly matchedOwner: boolean;
      readonly status?: OrchestrationV2RemoteStopStatus;
    }
  | {
      readonly state: "remote_state_unknown";
      readonly matchedOwner: true;
      readonly detail: string;
      readonly needsAttention: boolean;
      readonly unrecoverable?: boolean;
      readonly status: OrchestrationV2RemoteStopStatus;
    };

export interface ProviderTurnControlServiceV2Shape {
  readonly interrupt: (input: {
    readonly subagent?: {
      readonly id: NodeId;
      readonly nativeTaskId: string;
      readonly requestedAt?: DateTime.Utc;
    };
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly runId?: RunId | undefined;
    readonly routeOwnerRunId?: RunId | undefined;
    readonly remoteStopAccepted?: boolean | undefined;
  }) => Effect.Effect<
    void | ProviderAdapter.ProviderAdapterV2SubagentOutcome,
    ProviderTurnControlError
  >;
  readonly steer: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly messageId: MessageId;
    readonly modelSelection?: ModelSelection;
  }) => Effect.Effect<void, ProviderTurnControlError>;
  /** Best effort: a turn that ended or moved sessions picks the selection up when it next starts. */
  readonly applyModelSelection: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterV2Error
  >;
  /** Best effort: a provider thread that is no longer live picks the title up when its next turn starts. */
  readonly applyThreadTitle: (input: {
    readonly threadId: ThreadId;
    readonly title: string;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterV2Error
  >;
  readonly interruptAndAwaitTerminal: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly replacementProviderSessionId?: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly interruptedAttemptId: RunAttemptId;
    readonly routeOwnerRunId?: RunId | undefined;
    readonly shouldAbort?: Effect.Effect<boolean> | undefined;
    readonly onAborted?: (() => void) | undefined;
  }) => Effect.Effect<void, ProviderTurnControlError>;
  readonly stopRemoteWorkspace?: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId?: RunId | undefined;
    readonly routeOwnerRunId?: RunId | undefined;
    readonly warnRunId?: RunId | undefined;
    readonly willRetry?: boolean | undefined;
    readonly strictOwnerMatch?: boolean | undefined;
    readonly shouldAbort?: Effect.Effect<boolean> | undefined;
    readonly onAborted?: (() => void) | undefined;
    readonly onOutcome?: ((outcome: { readonly matchedOwner: boolean }) => void) | undefined;
  }) => Effect.Effect<void, RemoteWorkspaceStopError>;
}

const buildRemoteStopUpdatedEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly now: DateTime.Utc;
  readonly status: OrchestrationV2RemoteStopStatus;
}): OrchestrationV2DomainEvent => ({
  id: EventId.make(
    `event:remote-stop-status:${input.threadId}:${DateTime.toEpochMillis(input.now)}:${++remoteStopWarningEventSeq}`,
  ),
  type: "thread.remote-stop-updated",
  threadId: input.threadId,
  ...(input.runId === undefined ? {} : { runId: input.runId }),
  occurredAt: input.now,
  payload: input.status,
});

const buildRemoteStopUnconfirmedTurnItemEvent = (input: {
  readonly threadId: ThreadId;
  readonly targetRun: {
    readonly id: RunId;
    readonly rootNodeId: NodeId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerInstanceId: ProviderInstanceId;
  };
  readonly providerTurnId: ProviderTurnId | null;
  readonly turnItems: ReadonlyArray<{
    readonly id: TurnItemId;
    readonly runId: RunId | null;
    readonly ordinal: number;
    readonly startedAt: DateTime.Utc | null;
  }>;
  readonly detail: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent => {
  const itemId = IdAllocator.derive.runSignalTurnItem({
    runId: input.targetRun.id,
    signal: "remote-stop-unconfirmed",
  });
  const existingItem = input.turnItems.find((item) => item.id === itemId);
  const ordinal =
    existingItem?.ordinal ??
    Math.max(
      0,
      ...input.turnItems
        .filter((item) => item.runId === input.targetRun.id)
        .map((item) => item.ordinal),
    ) + 1;
  return {
    id: EventId.make(
      `event:remote-stop-unconfirmed:${input.targetRun.id}:${DateTime.toEpochMillis(input.now)}:${++remoteStopWarningEventSeq}`,
    ),
    type: "turn-item.updated",
    threadId: input.threadId,
    runId: input.targetRun.id,
    nodeId: input.targetRun.rootNodeId,
    providerInstanceId: input.targetRun.providerInstanceId,
    occurredAt: input.now,
    payload: {
      id: itemId,
      threadId: input.threadId,
      runId: input.targetRun.id,
      nodeId: input.targetRun.rootNodeId,
      providerThreadId: input.targetRun.providerThreadId,
      providerTurnId: input.providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "failed",
      startedAt: existingItem?.startedAt ?? input.now,
      completedAt: input.now,
      updatedAt: input.now,
      type: "error",
      title: "Remote job stop unconfirmed",
      failure: makeProviderFailure({
        class: "provider_error",
        message: input.detail,
      }),
    },
  };
};

export const executeCommittedRemoteWorkspaceStop = Effect.fn(
  "ProviderTurnControlService.executeCommittedRemoteWorkspaceStop",
)(function* (input: {
  readonly remoteRoutes: RemoteBinding.RemoteRoutes;
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly threadId: ThreadId;
  readonly targetRunId?: RunId | undefined;
  readonly routeOwnerRunId?: RunId | undefined;
  readonly warnRunId?: RunId | undefined;
  readonly willRetry?: boolean | undefined;
  readonly strictOwnerMatch?: boolean | undefined;
  readonly shouldAbort?: Effect.Effect<boolean> | undefined;
  readonly onAborted?: (() => void) | undefined;
}): Effect.fn.Return<CommittedRemoteWorkspaceStopOutcome, RemoteWorkspaceStopError> {
  const mapPersistenceError = (cause: unknown) =>
    new RemoteWorkspaceStopError({
      threadId: input.threadId,
      reason: "persistence",
      cause,
    });

  const recordsOpt = yield* Effect.suspend(() =>
    input.projections.getThreadRecords(input.threadId, ["runs", "turnItems"]),
  ).pipe(
    Effect.asSome,
    Effect.catchTags({
      ProjectionStoreThreadNotFoundError: () => Effect.succeedNone,
    }),
    Effect.mapError(mapPersistenceError),
  );

  const allowedRunIds = new Set<RunId>();
  if (input.targetRunId !== undefined) allowedRunIds.add(input.targetRunId);
  if (input.routeOwnerRunId !== undefined) allowedRunIds.add(input.routeOwnerRunId);

  const hasNewerRunAfterAllowed = (
    runs: ReadonlyArray<{
      readonly id: RunId;
      readonly ordinal: number;
      readonly startedAt: DateTime.Utc | null;
      readonly status: string;
    }>,
  ) => {
    if (allowedRunIds.size === 0) return false;
    const allowedRuns = runs.filter((run) => allowedRunIds.has(run.id));
    if (allowedRuns.length === 0) return true;
    const maxAllowedOrdinal = Math.max(...allowedRuns.map((run) => run.ordinal));
    return runs.some(
      (run) =>
        !allowedRunIds.has(run.id) &&
        run.ordinal > maxAllowedOrdinal &&
        (run.startedAt !== null || (run.status !== "queued" && run.status !== "cancelled")),
    );
  };

  const persistStatus = (
    status: OrchestrationV2RemoteStopStatus,
    extraEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [],
    runId?: RunId,
  ) =>
    Option.isNone(recordsOpt)
      ? Effect.void
      : Effect.suspend(() =>
          input.eventSink.write({
            events: [
              buildRemoteStopUpdatedEvent({
                threadId: input.threadId,
                runId,
                now: DateTime.makeUnsafe(status.updatedAt),
                status,
              }),
              ...extraEvents,
            ],
          }),
        ).pipe(Effect.mapError(mapPersistenceError), Effect.asVoid);

  const unownedRouteAllowed =
    input.strictOwnerMatch === true
      ? false
      : allowedRunIds.size === 0
        ? true
        : Option.isSome(recordsOpt)
          ? !hasNewerRunAfterAllowed(recordsOpt.value.runs)
          : false;
  const ownerMatches = (actualOwner: RunId | undefined) =>
    input.strictOwnerMatch === true
      ? actualOwner !== undefined && allowedRunIds.has(actualOwner)
      : allowedRunIds.size === 0
        ? true
        : actualOwner !== undefined
          ? allowedRunIds.has(actualOwner)
          : unownedRouteAllowed;

  if (input.shouldAbort !== undefined) {
    // Warm up RemoteRoutes before the async abort check so ensureReady() completes with no disk I/O gap.
    yield* RemoteBinding.prepareRemoteStopIfOwnedEffect(
      input.remoteRoutes,
      input.threadId,
      () => false,
    );
    if (yield* input.shouldAbort) {
      input.onAborted?.();
      return { state: "remote_terminal_confirmed", matchedOwner: false };
    }
  }

  let abortedByGuard = false;
  const checkLiveHumanWaitSync = (): boolean => {
    if (input.shouldAbort === undefined) return false;
    if (ProjectionStore.hasLiveHumanWaitSync(input.threadId)) {
      abortedByGuard = true;
      input.onAborted?.();
      return true;
    }
    return false;
  };

  const remoteStop = yield* RemoteBinding.prepareRemoteStopIfOwnedEffect(
    input.remoteRoutes,
    input.threadId,
    (actualOwner) => ownerMatches(actualOwner) && !checkLiveHumanWaitSync(),
  );
  if (abortedByGuard || (input.shouldAbort !== undefined && (yield* input.shouldAbort))) {
    if (!abortedByGuard) input.onAborted?.();
    return { state: "remote_terminal_confirmed", matchedOwner: false };
  }
  if (!remoteStop.matchedOwner) {
    if (Option.isNone(recordsOpt)) {
      return { state: "remote_terminal_confirmed", matchedOwner: false };
    }
    const existingStatus = recordsOpt.value.thread.remoteStopStatus;
    const statusMatchesThisStop =
      existingStatus !== undefined &&
      existingStatus !== null &&
      (allowedRunIds.size === 0 ||
        (existingStatus.runId != null
          ? allowedRunIds.has(existingStatus.runId)
          : !hasNewerRunAfterAllowed(recordsOpt.value.runs)));
    if (existingStatus?.state === "remote_terminal_confirmed" && statusMatchesThisStop) {
      return { state: "remote_terminal_confirmed", matchedOwner: false };
    }
    const supersededByNewerRun =
      allowedRunIds.size > 0 &&
      hasNewerRunAfterAllowed(recordsOpt.value.runs) &&
      !(
        existingStatus !== undefined &&
        existingStatus !== null &&
        existingStatus.state !== "remote_terminal_confirmed" &&
        existingStatus.runId != null &&
        allowedRunIds.has(existingStatus.runId)
      );
    if (supersededByNewerRun) {
      return { state: "remote_terminal_confirmed", matchedOwner: false };
    }
    const now = yield* DateTime.now;
    const resolvedRunId =
      (statusMatchesThisStop ? existingStatus?.runId : undefined) ??
      input.targetRunId ??
      input.routeOwnerRunId ??
      null;
    if (input.remoteRoutes.hasConfirmedStop(input.threadId, ownerMatches)) {
      const confirmedStatus: OrchestrationV2RemoteStopStatus = {
        state: "remote_terminal_confirmed",
        needsAttention: false,
        runId: resolvedRunId,
        writerLockHolderThreadId: input.remoteRoutes.getWriterLockHolder(input.threadId),
        detail: null,
        updatedAt: DateTime.formatIso(now),
      };
      yield* persistStatus(confirmedStatus, [], resolvedRunId ?? undefined);
      return {
        state: "remote_terminal_confirmed",
        matchedOwner: true,
        status: confirmedStatus,
      };
    }
    // Without an active or confirmed route (including legacy upgraded outbox rows with no
    // remoteStopStatus), confirmation cannot be assumed; persist unknown and require attention.
    const detail =
      (statusMatchesThisStop ? existingStatus?.detail : undefined) ??
      "Remote stop confirmation could not be recovered because the remote route is no longer active.";
    const writerLockHolderThreadId =
      input.remoteRoutes.getWriterLockHolder(input.threadId) ??
      (statusMatchesThisStop ? (existingStatus?.writerLockHolderThreadId ?? null) : null);
    const alreadyDurableUnrecoverable =
      statusMatchesThisStop &&
      existingStatus?.state === "remote_state_unknown" &&
      existingStatus.needsAttention === true &&
      (existingStatus.runId ?? null) === resolvedRunId &&
      (existingStatus.writerLockHolderThreadId ?? null) === writerLockHolderThreadId &&
      existingStatus.detail === detail;
    const unrecoverableStatus: OrchestrationV2RemoteStopStatus = alreadyDurableUnrecoverable
      ? existingStatus
      : {
          state: "remote_state_unknown",
          needsAttention: true,
          runId: resolvedRunId,
          writerLockHolderThreadId,
          detail,
          updatedAt: DateTime.formatIso(now),
        };
    if (!alreadyDurableUnrecoverable) {
      yield* persistStatus(unrecoverableStatus, [], resolvedRunId ?? undefined);
    }
    yield* Effect.logWarning("Remote job stop confirmation unrecoverable without active route", {
      threadId: input.threadId,
      runId: unrecoverableStatus.runId,
      writerLockHolderThreadId,
      detail,
    });
    return {
      state: "remote_state_unknown",
      matchedOwner: true,
      detail,
      needsAttention: true,
      unrecoverable: true,
      status: unrecoverableStatus,
    };
  }

  const now = yield* DateTime.now;
  const resolvedRunId =
    input.targetRunId ??
    input.routeOwnerRunId ??
    (Option.isSome(recordsOpt) ? (recordsOpt.value.thread.remoteStopStatus?.runId ?? null) : null);
  if (remoteStop.confirmed) {
    const confirmedStatus: OrchestrationV2RemoteStopStatus = {
      state: "remote_terminal_confirmed",
      needsAttention: false,
      runId: resolvedRunId,
      writerLockHolderThreadId: input.remoteRoutes.getWriterLockHolder(input.threadId),
      detail: null,
      updatedAt: DateTime.formatIso(now),
    };
    yield* persistStatus(confirmedStatus, [], resolvedRunId ?? undefined);
    return {
      state: "remote_terminal_confirmed",
      matchedOwner: true,
      status: confirmedStatus,
    };
  }

  const detail = remoteStop.detail ?? "Remote runner did not confirm that running jobs stopped.";
  const needsAttention = input.willRetry !== true;
  const writerLockHolderThreadId = input.remoteRoutes.getWriterLockHolder(input.threadId);
  const warnRun = Option.isSome(recordsOpt)
    ? [
        ...(input.warnRunId === undefined
          ? []
          : recordsOpt.value.runs.filter((run) => run.id === input.warnRunId)),
        ...(input.targetRunId === undefined
          ? []
          : recordsOpt.value.runs.filter((run) => run.id === input.targetRunId)),
        ...(input.routeOwnerRunId === undefined
          ? []
          : recordsOpt.value.runs.filter((run) => run.id === input.routeOwnerRunId)),
        ...[...recordsOpt.value.runs].toReversed(),
      ].find(
        (
          run,
        ): run is typeof run & {
          readonly rootNodeId: NodeId;
          readonly providerThreadId: ProviderThreadId;
        } => run.rootNodeId !== null && run.providerThreadId !== null,
      )
    : undefined;
  const unknownStatus: OrchestrationV2RemoteStopStatus = {
    state: "remote_state_unknown",
    needsAttention,
    runId: resolvedRunId,
    writerLockHolderThreadId,
    detail,
    updatedAt: DateTime.formatIso(now),
  };
  const extraEvents =
    Option.isSome(recordsOpt) && warnRun !== undefined
      ? [
          buildRemoteStopUnconfirmedTurnItemEvent({
            threadId: input.threadId,
            targetRun: warnRun,
            providerTurnId: null,
            turnItems: recordsOpt.value.turnItems,
            detail,
            now,
          }),
        ]
      : [];
  yield* persistStatus(unknownStatus, extraEvents, unknownStatus.runId ?? undefined);
  yield* Effect.logWarning("Remote job stop unconfirmed", {
    threadId: input.threadId,
    runId: unknownStatus.runId,
    writerLockHolderThreadId,
    needsAttention,
    detail,
  });
  return {
    state: "remote_state_unknown",
    matchedOwner: true,
    detail,
    needsAttention,
    status: unknownStatus,
  };
});

export class ProviderTurnControlServiceV2 extends Context.Service<
  ProviderTurnControlServiceV2,
  ProviderTurnControlServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnControlService/ProviderTurnControlServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnControlServiceV2,
  never,
  | EventSink.EventSinkV2
  | McpAppModelContext.McpAppModelContext
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
> = Layer.effect(
  ProviderTurnControlServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;

    const load = Effect.fn("ProviderTurnControlService.load")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerSessionId: ProviderSessionId;
      readonly replacementProviderSessionId?: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly operation: "interrupt" | "restart" | "steer";
      readonly messageId?: MessageId;
    }) {
      const context = yield* projections.getProviderControlContext(input.threadId, input);
      const { providerThread, providerTurn } = context;
      const targetsRecordedSession = providerThread?.providerSessionId === input.providerSessionId;
      const targetsCommittedReplacement =
        input.operation === "restart" &&
        input.replacementProviderSessionId !== undefined &&
        providerThread?.providerSessionId === input.replacementProviderSessionId;
      if (
        providerThread === undefined ||
        providerTurn === undefined ||
        (!targetsRecordedSession && !targetsCommittedReplacement) ||
        providerTurn.providerThreadId !== providerThread.id
      ) {
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause: "The recorded provider execution target is no longer valid.",
        });
      }
      // A restart-session command commits the replacement binding before its
      // process-bound effect runs. The old live runtime must still receive
      // the interrupt, but only when the projection matches the exact
      // replacement captured by that same durable effect.
      const interruptProviderThread = targetsRecordedSession
        ? providerThread
        : { ...providerThread, providerSessionId: input.providerSessionId };
      const continuingRun =
        input.operation === "steer" &&
        context.run?.status === "running" &&
        context.run.activeAttemptId === providerTurn.runAttemptId;
      if (providerTurn.status !== "running" && !continuingRun) {
        if (input.operation === "steer") {
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "steer",
            providerTurnId: input.providerTurnId,
            turnCompleted: providerTurn.status === "completed",
            cause: "The provider turn ended before the steering message was delivered.",
          });
        }
        return {
          context,
          providerThread: interruptProviderThread,
          providerTurn,
          session: Option.none(),
        };
      }
      const session = yield* sessions.get(input.providerSessionId);
      if (Option.isNone(session)) {
        // Interrupt/restart against a already-released session must not fail
        // the durable effect (and retry 5x). The turn may still look running
        // in projection until recovery/finalization; there is no live adapter
        // to interrupt.
        if (input.operation === "interrupt" || input.operation === "restart") {
          yield* Effect.logWarning(
            "Provider interrupt/restart found no live session; treating as already stopped",
            {
              threadId: input.threadId,
              operation: input.operation,
              providerSessionId: input.providerSessionId,
              providerTurnId: input.providerTurnId,
              providerTurnStatus: providerTurn.status,
            },
          );
          return {
            context,
            providerThread: interruptProviderThread,
            providerTurn,
            session: Option.none(),
          };
        }
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          cause: `Provider session ${input.providerSessionId} is not active.`,
        });
      }
      return { context, providerThread: interruptProviderThread, providerTurn, session };
    });

    const awaitSettled = Effect.fn("ProviderTurnControlService.awaitSettled")(function* (
      threadId: ThreadId,
      target: ProjectionStore.ProjectionProviderControlTarget,
    ) {
      const isSettled = projections
        .getProviderControlContext(threadId, target)
        .pipe(
          Effect.map(
            ({ providerTurn, attempt }) =>
              providerTurn?.status !== "running" && attempt?.status !== "running",
          ),
        );
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      if (yield* isSettled) return;
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "provider-turn.updated" || event.type === "run-attempt.updated",
        ),
        Stream.mapEffect(() => isSettled),
        Stream.takeUntil((settled) => settled),
        Stream.runDrain,
      );
    });

    return ProviderTurnControlServiceV2.of({
      applyModelSelection: Effect.fn("ProviderTurnControlService.applyModelSelection")(
        function* (input) {
          const { providerThread, providerTurn } = yield* projections.getRunningTurnContext(
            input.threadId,
          );
          if (
            providerThread?.id !== input.providerThreadId ||
            providerThread.providerSessionId !== input.providerSessionId ||
            providerTurn === undefined
          ) {
            return;
          }
          const session = yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session) || session.value.applyModelSelection === undefined) return;
          yield* session.value.applyModelSelection({
            providerThread,
            modelSelection: input.modelSelection,
          });
        },
      ),
      applyThreadTitle: Effect.fn("ProviderTurnControlService.applyThreadTitle")(function* (input) {
        const { thread, providerThreads } = yield* projections.getThreadRecords(input.threadId, [
          "providerThreads",
        ]);
        const providerThread = providerThreads.find(
          (candidate) => candidate.id === thread.activeProviderThreadId,
        );
        if (!providerThread?.providerSessionId) return;
        const session = yield* sessions.get(providerThread.providerSessionId);
        if (Option.isNone(session) || session.value.applyThreadTitle === undefined) return;
        yield* session.value.applyThreadTitle({ providerThread, title: input.title });
      }),
      interrupt: Effect.fn("ProviderTurnControlService.interrupt")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "interrupt" });
          const session = Option.isSome(loaded.session)
            ? loaded.session
            : yield* sessions.get(input.providerSessionId);
          const remoteRoutes =
            input.subagent === undefined &&
            sessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes
              ? sessions.remoteRoutes
              : undefined;
          const targetRunId =
            input.runId ?? loaded.context.run?.id ?? loaded.context.attempt?.runId;
          const allowedRunIds = new Set<RunId>();
          if (targetRunId !== undefined) allowedRunIds.add(targetRunId);
          if (input.routeOwnerRunId !== undefined) allowedRunIds.add(input.routeOwnerRunId);
          const ownerMatches = (actualOwner: RunId | undefined) =>
            allowedRunIds.size === 0
              ? true
              : actualOwner !== undefined
                ? allowedRunIds.has(actualOwner)
                : loaded.providerTurn.status === "running";
          const remoteStop =
            remoteRoutes !== undefined
              ? yield* RemoteBinding.prepareRemoteStopIfOwnedEffect(
                  remoteRoutes,
                  input.threadId,
                  ownerMatches,
                )
              : undefined;
          let remoteStopPersistenceError: unknown;
          const recordUnconfirmedRemoteStop = Effect.fn(
            "ProviderTurnControlService.recordUnconfirmedRemoteStop",
          )(
            function* (detail: string) {
              const recordsOpt = yield* Effect.suspend(() =>
                projections.getThreadRecords(input.threadId, ["runs", "turnItems"]),
              ).pipe(
                Effect.asSome,
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeedNone,
                }),
              );
              if (Option.isNone(recordsOpt)) {
                return;
              }
              const records = recordsOpt.value;
              const targetRun =
                (targetRunId === undefined
                  ? undefined
                  : records.runs.find((run) => run.id === targetRunId)) ??
                records.runs.find(
                  (run) =>
                    loaded.providerTurn.runAttemptId !== null &&
                    run.activeAttemptId === loaded.providerTurn.runAttemptId,
                ) ??
                records.runs.at(-1);
              const statusRunId = targetRunId ?? targetRun?.id ?? null;
              const now = yield* DateTime.now;
              const status: OrchestrationV2RemoteStopStatus = {
                state: "remote_state_unknown",
                needsAttention: true,
                runId: statusRunId,
                writerLockHolderThreadId: remoteRoutes?.getWriterLockHolder(input.threadId) ?? null,
                detail,
                updatedAt: DateTime.formatIso(now),
              };
              const events: Array<OrchestrationV2DomainEvent> = [
                buildRemoteStopUpdatedEvent({
                  threadId: input.threadId,
                  runId: statusRunId ?? undefined,
                  now,
                  status,
                }),
              ];
              if (
                targetRun !== undefined &&
                targetRun.rootNodeId !== null &&
                targetRun.providerThreadId !== null
              ) {
                events.push(
                  buildRemoteStopUnconfirmedTurnItemEvent({
                    threadId: input.threadId,
                    targetRun: {
                      id: targetRun.id,
                      rootNodeId: targetRun.rootNodeId,
                      providerThreadId: targetRun.providerThreadId,
                      providerInstanceId: targetRun.providerInstanceId,
                    },
                    providerTurnId: loaded.providerTurn.id,
                    turnItems: records.turnItems,
                    detail,
                    now,
                  }),
                );
              } else {
                yield* Effect.logWarning("Remote job stop unconfirmed", {
                  threadId: input.threadId,
                  detail,
                });
              }
              yield* eventSink.write({ events });
            },
            (effect) =>
              Effect.catchCauseIf(
                effect,
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.sync(() => {
                    remoteStopPersistenceError = Cause.squash(cause);
                  }).pipe(
                    Effect.andThen(
                      Effect.logWarning("Failed to record unconfirmed remote stop", {
                        threadId: input.threadId,
                        cause: Cause.pretty(cause),
                      }),
                    ),
                  ),
              ),
          );
          const unconfirmedDetail =
            input.subagent === undefined &&
            remoteStop !== undefined &&
            remoteStop.matchedOwner &&
            !remoteStop.confirmed
              ? (remoteStop.detail ?? "Remote runner did not confirm that running jobs stopped.")
              : undefined;
          const shouldRecordConfirmedRemoteStop =
            input.subagent === undefined &&
            remoteRoutes !== undefined &&
            remoteStop !== undefined &&
            ((remoteStop.matchedOwner &&
              remoteStop.confirmed &&
              (remoteStop.attempted || input.remoteStopAccepted === true)) ||
              (!remoteStop.matchedOwner &&
                input.remoteStopAccepted === true &&
                remoteRoutes.hasConfirmedStop(input.threadId, ownerMatches)));
          if (unconfirmedDetail !== undefined) {
            yield* recordUnconfirmedRemoteStop(unconfirmedDetail);
          } else if (shouldRecordConfirmedRemoteStop || input.remoteStopAccepted === true) {
            const now = yield* DateTime.now;
            const statusRunId = targetRunId ?? null;
            // Rebinding can evict the original confirmation. Recheck ownership in the write
            // transaction so a delayed retry cannot replace a newer run's stop status.
            const onlyIf =
              input.remoteStopAccepted === true
                ? projections.findThread(input.threadId).pipe(
                    Effect.map((thread) => {
                      const current = thread?.remoteStopStatus;
                      return (
                        current?.runId === statusRunId &&
                        (current.state === "stop_accepted" ||
                          (shouldRecordConfirmedRemoteStop &&
                            current.state === "remote_state_unknown"))
                      );
                    }),
                    Effect.orDie,
                  )
                : Effect.succeed(true);
            yield* eventSink
              .write({
                onlyIf,
                events: [
                  buildRemoteStopUpdatedEvent({
                    threadId: input.threadId,
                    runId: statusRunId ?? undefined,
                    now,
                    status: {
                      state: shouldRecordConfirmedRemoteStop
                        ? "remote_terminal_confirmed"
                        : "remote_state_unknown",
                      needsAttention: !shouldRecordConfirmedRemoteStop,
                      runId: statusRunId,
                      writerLockHolderThreadId:
                        remoteRoutes?.getWriterLockHolder(input.threadId) ?? null,
                      detail: shouldRecordConfirmedRemoteStop
                        ? null
                        : "Remote stop confirmation could not be recovered because the remote route is no longer active.",
                      updatedAt: DateTime.formatIso(now),
                    },
                  }),
                ],
              })
              .pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.sync(() => {
                      if (input.remoteStopAccepted === true) {
                        remoteStopPersistenceError = Cause.squash(cause);
                      }
                    }).pipe(
                      Effect.andThen(
                        Effect.logWarning("Failed to record remote stop status", {
                          threadId: input.threadId,
                          cause: Cause.pretty(cause),
                        }),
                      ),
                    ),
                ),
              );
          }
          const failUnconfirmedRemoteStop = (detail: string) =>
            new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "interrupt",
              providerTurnId: input.providerTurnId,
              unresponsive: true,
              ...(remoteStopPersistenceError === undefined
                ? { cause: new Error(detail) }
                : { remoteStopPersistenceFailed: true, cause: remoteStopPersistenceError }),
            });
          const failRemoteStopPersistence = () =>
            new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "interrupt",
              providerTurnId: input.providerTurnId,
              remoteStopPersistenceFailed: true,
              cause: remoteStopPersistenceError,
            });
          if (Option.isNone(session)) {
            if (input.subagent !== undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "No live provider session can confirm this subagent's outcome.",
              });
            }
            if (unconfirmedDetail !== undefined) {
              return yield* failUnconfirmedRemoteStop(unconfirmedDetail);
            }
            if (remoteStopPersistenceError !== undefined) {
              return yield* failRemoteStopPersistence();
            }
            return;
          }
          if (input.subagent !== undefined) {
            if (session.value.stopSubagent === undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "The provider does not support stopping a native subagent.",
              });
            }
            return yield* session.value.stopSubagent({
              providerThread: loaded.providerThread,
              nativeTaskId: input.subagent.nativeTaskId,
              ...(input.subagent.requestedAt === undefined
                ? {}
                : { requestedAt: input.subagent.requestedAt }),
            });
          }
          // Settled turns still reach adapters, which alone know whether background work remains.
          yield* session.value
            .interruptTurn({
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              requestRuntimeRestart: true,
            })
            .pipe(
              Effect.catchCauseIf(
                (cause) =>
                  remoteStopPersistenceError !== undefined && !Cause.hasInterruptsOnly(cause),
                () => Effect.fail(failRemoteStopPersistence()),
              ),
              Effect.catchTags({
                ProviderAdapterInterruptTimeoutError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "interrupt",
                      providerTurnId: input.providerTurnId,
                      unresponsive: true,
                      cause,
                    }),
                  ),
              }),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause) && unconfirmedDetail !== undefined,
                (cause) =>
                  Effect.logWarning(
                    "Provider interrupt failed after unconfirmed remote stop; keeping interrupt unresponsive",
                    {
                      threadId: input.threadId,
                      providerTurnId: input.providerTurnId,
                      cause: Cause.pretty(cause),
                    },
                  ),
              ),
            );
          if (loaded.providerTurn.status === "running") {
            // Let native terminal ingestion finalize the attempt before the Stop follow-up repairs it.
            const { runAttemptId } = loaded.providerTurn;
            yield* awaitSettled(input.threadId, {
              providerThreadId: input.providerThreadId,
              providerTurnId: input.providerTurnId,
              ...(runAttemptId === null ? {} : { attemptId: runAttemptId }),
            }).pipe(Effect.timeoutOption("2 seconds"));
          }
          if (unconfirmedDetail !== undefined) {
            return yield* failUnconfirmedRemoteStop(unconfirmedDetail);
          }
          if (remoteStopPersistenceError !== undefined) {
            return yield* failRemoteStopPersistence();
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "interrupt",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptAndAwaitTerminal: Effect.fn("ProviderTurnControlService.interruptAndAwaitTerminal")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "restart" });
          if (
            input.shouldAbort !== undefined &&
            sessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes
          ) {
            // Warm up RemoteRoutes before the async abort check so ensureReady() has no disk I/O gap.
            yield* RemoteBinding.prepareRemoteStopIfOwnedEffect(
              sessions.remoteRoutes,
              input.threadId,
              () => false,
            );
          }
          if (input.shouldAbort !== undefined && (yield* input.shouldAbort)) {
            input.onAborted?.();
            return;
          }
          let abortedByGuard = false;
          const checkLiveHumanWaitSync = (): boolean => {
            if (input.shouldAbort === undefined) return false;
            if (ProjectionStore.hasLiveHumanWaitSync(input.threadId)) {
              abortedByGuard = true;
              input.onAborted?.();
              return true;
            }
            return false;
          };
          const remoteStop =
            sessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes
              ? input.routeOwnerRunId !== undefined
                ? yield* RemoteBinding.prepareRemoteStopIfOwnedEffect(
                    sessions.remoteRoutes,
                    input.threadId,
                    (ownerRunId) =>
                      ownerRunId === input.routeOwnerRunId && !checkLiveHumanWaitSync(),
                  )
                : input.shouldAbort !== undefined
                  ? yield* RemoteBinding.prepareRemoteStopIfOwnedEffect(
                      sessions.remoteRoutes,
                      input.threadId,
                      () => !checkLiveHumanWaitSync(),
                    )
                  : yield* RemoteBinding.prepareRemoteStopEffect(
                      sessions.remoteRoutes,
                      input.threadId,
                    )
              : undefined;
          if (abortedByGuard || (input.shouldAbort !== undefined && (yield* input.shouldAbort))) {
            if (!abortedByGuard) input.onAborted?.();
            return;
          }
          if (remoteStop && !remoteStop.confirmed) {
            if (Option.isSome(loaded.session)) {
              if (input.shouldAbort === undefined || !(yield* input.shouldAbort)) {
                yield* Effect.ignoreCause(
                  loaded.session.value.interruptTurn({
                    providerThread: loaded.providerThread,
                    providerTurnId: loaded.providerTurn.id,
                  }),
                );
              } else {
                input.onAborted?.();
                return;
              }
            }
            return yield* new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "restart",
              providerTurnId: input.providerTurnId,
              unresponsive: true,
              cause: new Error(
                remoteStop.detail ?? "Remote runner did not confirm that running jobs stopped.",
              ),
            });
          }
          if (Option.isNone(loaded.session)) {
            // Without a live adapter, no terminal event can arrive; proceed to detach/start without polling.
            if (loaded.providerTurn.status === "running") {
              yield* Effect.logWarning(
                "Provider restart interrupt skipped; no live session for a still-projected running turn",
                {
                  threadId: input.threadId,
                  providerSessionId: input.providerSessionId,
                  providerTurnId: input.providerTurnId,
                },
              );
            }
            return;
          }

          if (input.shouldAbort !== undefined && (yield* input.shouldAbort)) {
            input.onAborted?.();
            return;
          }

          yield* loaded.session.value.interruptTurn({
            providerThread: loaded.providerThread,
            providerTurnId: loaded.providerTurn.id,
          });

          for (let remaining = 1_000; remaining > 0; remaining -= 1) {
            const { providerTurn, attempt } = yield* projections.getProviderControlContext(
              input.threadId,
              {
                providerThreadId: input.providerThreadId,
                providerTurnId: input.providerTurnId,
                attemptId: input.interruptedAttemptId,
              },
            );
            if (
              providerTurn !== undefined &&
              providerTurn.status !== "running" &&
              attempt !== undefined &&
              attempt.status !== "running"
            ) {
              return;
            }
            // Yield through Node's event loop; detached ingestion cannot advance a deterministic Effect clock.
            yield* yieldToRuntime;
          }
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "restart",
            providerTurnId: input.providerTurnId,
            cause: `Provider turn ${input.providerTurnId} did not terminalize before restart.`,
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "restart",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      steer: Effect.fn("ProviderTurnControlService.steer")(
        function* (input) {
          const context = yield* projections.getProviderControlContext(input.threadId, input);
          const ownership = context.message?.delegatedCompletion;
          if (ownership !== undefined) {
            const projection = yield* projections.getThreadRecords(input.threadId, ["runs"], {
              runIds: [ownership.parentRunId],
            });
            const cohort = projection.runs.find(
              (run) => run.id === ownership.parentRunId,
            )?.delegatedCompletion;
            if (
              cohort?.disposition !== "open" ||
              cohort.delivery?.messageId !== input.messageId ||
              cohort.delivery.generation !== ownership.generation ||
              cohort.delivery.taskIds.length === 0
            )
              return;
          }
          const loaded = yield* load({ ...input, operation: "steer" });
          if (Option.isNone(loaded.session)) return;
          const { message: storedMessage, run } = loaded.context;
          if (storedMessage === undefined || run === undefined) {
            return yield* new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              providerTurnId: input.providerTurnId,
              cause: "The persisted steering message or target run is missing.",
            });
          }
          const message = withMessageReferences(storedMessage, loaded.session.value, false);
          const appContext = yield* McpAppModelContext.forProvider(
            mcpAppModelContext,
            input.threadId,
          );
          yield* loaded.session.value
            .steerTurn({
              threadId: input.threadId,
              runId: run.id,
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(appContext.length === 0 ? {} : { appContext }),
              message: {
                messageId: message.id,
                text: withMessageSenderNote(
                  message,
                  projectComposerContextForProvider({
                    text: message.text,
                    records: message.context?.records ?? [],
                  }),
                ),
                attachments: message.attachments,
                createdBy: message.createdBy,
                creationSource: message.creationSource,
                ...(message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: message.scheduledTaskId }),
                ...(message.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: message.senderThreadId }),
              },
            })
            .pipe(
              Effect.catchTags({
                ProviderAdapterSteerDeclinedError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "steer",
                      providerTurnId: input.providerTurnId,
                      steerDeclined: true,
                      cause,
                    }),
                  ),
              }),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (isProviderTurnControlError(cause)) return yield* cause;
                  const current = yield* projections.getProviderControlContext(
                    input.threadId,
                    input,
                  );
                  const status = current.providerTurn?.status;
                  return yield* new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    turnCompleted: status === "completed",
                    cause,
                  });
                }),
              ),
            );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      stopRemoteWorkspace: Effect.fn("ProviderTurnControlService.stopRemoteWorkspace")(
        function* (input) {
          if (!(sessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes)) return;
          const outcome = yield* executeCommittedRemoteWorkspaceStop({
            remoteRoutes: sessions.remoteRoutes,
            projections,
            eventSink,
            threadId: input.threadId,
            targetRunId: input.targetRunId,
            routeOwnerRunId: input.routeOwnerRunId,
            warnRunId: input.warnRunId,
            willRetry: input.willRetry,
            strictOwnerMatch: input.strictOwnerMatch,
            shouldAbort: input.shouldAbort,
            onAborted: input.onAborted,
          });
          input.onOutcome?.({ matchedOwner: outcome.matchedOwner });
          if (outcome.state === "remote_state_unknown") {
            return yield* new RemoteWorkspaceStopError({
              threadId: input.threadId,
              reason: "unconfirmed",
              needsAttention: outcome.needsAttention,
              ...(outcome.unrecoverable === true ? { unrecoverable: true } : {}),
            });
          }
        },
      ),
    });
  }),
);
