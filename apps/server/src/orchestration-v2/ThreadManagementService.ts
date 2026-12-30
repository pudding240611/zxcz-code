import type {
  NodeId,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
} from "@t3tools/contracts";
import type {
  ActiveThreadListEntry,
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import {
  type ChatAttachment,
  CommandId,
  isDelegatedAppThread,
  isListedThreadLineage,
  isOrchestrationV2WorkActive,
  MessageId,
  NonNegativeInt,
  OrchestrationV2StopWorkflowError,
  type OrchestrationV2StopWorkflowInput,
  OrchestrationV2ForceStopThreadError,
  type OrchestrationV2ForceStopThreadInput,
  type OrchestrationV2ForceStopThreadResult,
  type OrchestrationV2RemoteStopStatus,
  type ModelOrchestrationTaskRole,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2Command,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2CreationSource,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2WorkflowOrigin,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadTranscript,
  type OrchestrationV2TurnItem,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ProviderInstanceId,
  type ProviderSessionId,
  RunId,
  linkOriginIsFenced,
  type ScheduledTaskId,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import { PrivateThreadAudience } from "../memory/PrivateMemoryThreads.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { projectedRowEncodedBytes } from "./threadHistoryPaging.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  DelegatedStopScope,
  DispatchModeLimit,
  exceededDispatchModeLimit,
  isRunExcludedByStopScope,
  narrowToCeiling,
} from "./DispatchModeLimit.ts";
import { projectTurnItemForDetail } from "./WireProjection.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectAccessPolicy from "../policy/ProjectAccessPolicy.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import { checkOutput, isBuiltinMcpDisabledByEnv, outputRequestProblem } from "./runOutput.ts";
import { routineSpan } from "@t3tools/shared/observability";

export type ThreadManagementSendMode = "auto" | "queue" | "steer" | "restart";

export interface ThreadManagementProvenance {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export function withCreationProvenance(
  command: OrchestrationV2Command,
  provenance: ThreadManagementProvenance,
): OrchestrationV2Command {
  switch (command.type) {
    case "thread.create": {
      // Only the server stamps a link's origin or folds in a first message, so a client cannot.
      const {
        linkOrigin: _linkOrigin,
        delegatedFrom: _delegatedFrom,
        initialMessage: _initialMessage,
        workflowRun: _workflowRun,
        ...rest
      } = command;
      return { ...rest, ...provenance };
    }
    case "message.dispatch": {
      const {
        workflowOwner: _workflowOwner,
        usageLimitContinuationOfRunId: _usageLimitContinuationOfRunId,
        quotaFailoverOfRunId: _quotaFailoverOfRunId,
        usageLimitRecoveryRequestId: _usageLimitRecoveryRequestId,
        ...rest
      } = command;
      return { ...rest, ...provenance };
    }
    case "thread.metadata.update": {
      if (command.limitRecovery == null) return command;
      const {
        wakeAt: _wakeAt,
        source: _source,
        cancelled: _cancelled,
        ...limitRecovery
      } = command.limitRecovery;
      return { ...command, limitRecovery };
    }
    case "thread.fork":
    case "thread.merge_back":
    case "delegated_task.request":
      return { ...command, ...provenance };
    default:
      return command;
  }
}

function existingThreadIdsForCommand(
  command: OrchestrationV2ServerCommand,
): ReadonlyArray<ThreadId> {
  switch (command.type) {
    case "thread.create":
      return [];
    // Read-state commands only rewrite the thread payload's visited/unread
    // watermark and open stats; they never touch messages, so they do not need the imported
    // v1 transcript hydrated first. Visits fire on every thread-activity bump
    // while a thread is open, so keeping them off the import path matters.
    case "thread.visit":
    case "thread.mark-unread":
      return [];
    case "thread.fork":
      return [command.sourceThreadId];
    case "thread.merge_back":
      return command.sourceThreadId === command.targetThreadId
        ? [command.sourceThreadId]
        : [command.sourceThreadId, command.targetThreadId];
    case "delegated_task.request":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
      return [command.parentThreadId];
    case "thread.created.record":
      return command.parentThreadId === command.targetThreadId
        ? [command.parentThreadId]
        : [command.parentThreadId, command.targetThreadId];
    default:
      return [command.threadId];
  }
}

export type ThreadManagementTerminalRunStatus = Extract<
  OrchestrationV2Run["status"],
  "completed" | "failed" | "cancelled" | "interrupted" | "rolled_back"
>;

export interface ThreadManagementSendInput {
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: OrchestrationV2LinkedSender;
  readonly workflowOwner?: OrchestrationV2WorkflowOrigin;
  readonly taskRole?: ModelOrchestrationTaskRole;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly modelSelection?: ModelSelection;
  readonly mode: ThreadManagementSendMode;
  /** Start a new provider session; the orchestrator queues it instead of steering. */
  readonly freshContext?: boolean;
  /** Ask the run for a result as data matching this JSON Schema; it is queued, never steered. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>>;
  readonly localWorkspaceOnly?: true;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export interface ThreadManagementSendResult {
  readonly dispatch: Orchestrator.OrchestratorV2DispatchResult;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "turnItems"
  >;
  readonly message: OrchestrationV2ConversationMessage;
  readonly run: OrchestrationV2Run;
  readonly turnItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> | null;
  readonly delivery: "started" | "queued" | "steered" | "restarted";
}

export interface ThreadManagementWaitInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly timeoutMs: number;
  /**
   * Also wait until the thread's own delegated work settles: an ended run
   * still owes the thread's answer while a child, a background task or a
   * completion delivery will wake it again, as a delegated task's result does.
   */
  readonly untilDelegatedWorkSettled?: boolean;
  /**
   * Also wait until the run has the result it was asked for. A turn may end without one while
   * its agent waits to be woken, and submit it from a later turn.
   */
  readonly untilOutput?: boolean;
}

export interface ThreadManagementWaitResult {
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run | null;
  readonly timedOut: boolean;
  /** With `untilDelegatedWorkSettled`, once settled: the run with the thread's final answer. */
  readonly resultRun?: OrchestrationV2Run;
}

export interface ThreadManagementInterruptInput {
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly reason?: string;
}

export type ThreadManagementInterruptResult =
  | {
      readonly type: "interrupt_requested";
      readonly run: OrchestrationV2Run;
      readonly dispatch: Orchestrator.OrchestratorV2DispatchResult;
    }
  | { readonly type: "no_active_run" }
  | {
      readonly type: "already_terminal";
      readonly run: OrchestrationV2Run & { readonly status: ThreadManagementTerminalRunStatus };
    };

export class ThreadManagementThreadNotFoundError extends Schema.TaggedError<ThreadManagementThreadNotFoundError>()(
  "ThreadManagementThreadNotFoundError",
  {
    projectId: ProjectId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found in project ${this.projectId}.`;
  }
}

export class ThreadTranscriptTooLargeError extends Schema.TaggedError<ThreadTranscriptTooLargeError>()(
  "ThreadTranscriptTooLargeError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The thread transcript exceeds the file attachment limit.";
  }
}

export class ThreadManagementRunNotFoundError extends Schema.TaggedError<ThreadManagementRunNotFoundError>()(
  "ThreadManagementRunNotFoundError",
  {
    threadId: ThreadId,
    runId: RunId,
  },
) {
  override get message(): string {
    return `Run ${this.runId} does not belong to thread ${this.threadId}.`;
  }
}

export class ThreadManagementThreadArchivedError extends Schema.TaggedError<ThreadManagementThreadArchivedError>()(
  "ThreadManagementThreadArchivedError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} is archived and cannot receive messages.`;
  }
}

export class ThreadManagementNoSteerableRunError extends Schema.TaggedError<ThreadManagementNoSteerableRunError>()(
  "ThreadManagementNoSteerableRunError",
  {
    threadId: ThreadId,
    mode: Schema.Literals(["steer", "restart"]),
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} has no running turn that can be ${this.mode === "steer" ? "steered" : "restarted"}.`;
  }
}

export class ThreadManagementRunOutputRejectedError extends Schema.TaggedError<ThreadManagementRunOutputRejectedError>()(
  "ThreadManagementRunOutputRejectedError",
  {
    threadId: ThreadId,
    /** One of a few fixed sentences. What a submission got wrong is in `cause`. */
    problem: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.problem;
  }
}

export class ThreadManagementThreadNotInterruptibleError extends Schema.TaggedError<ThreadManagementThreadNotInterruptibleError>()(
  "ThreadManagementThreadNotInterruptibleError",
  {
    threadId: ThreadId,
    runId: RunId,
  },
) {
  override get message(): string {
    return `Run ${this.runId} is not currently interruptible.`;
  }
}

export class ThreadManagementProjectionLoadError extends Schema.TaggedError<ThreadManagementProjectionLoadError>()(
  "ThreadManagementProjectionLoadError",
  {
    projectId: ProjectId,
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Unable to load thread ${this.threadId} in project ${this.projectId}.`;
  }
}

export class ThreadManagementProjectThreadsListError extends Schema.TaggedError<ThreadManagementProjectThreadsListError>()(
  "ThreadManagementProjectThreadsListError",
  {
    projectId: Schema.optional(ProjectId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.projectId === undefined
      ? "Unable to list threads."
      : `Unable to list threads in project ${this.projectId}.`;
  }
}

export class ThreadManagementDurableRunProjectionError extends Schema.TaggedError<ThreadManagementDurableRunProjectionError>()(
  "ThreadManagementDurableRunProjectionError",
  {
    threadId: ThreadId,
    messageId: MessageId,
  },
) {
  override get message(): string {
    return `Message ${this.messageId} was accepted on thread ${this.threadId} without a durable run projection.`;
  }
}

export class ThreadManagementWorktreeRestoreError extends Schema.TaggedError<ThreadManagementWorktreeRestoreError>()(
  "ThreadManagementWorktreeRestoreError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const detail = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Couldn't recreate the missing workspace of thread ${this.threadId}, so the message was not sent.${detail}`;
  }
}

export class ThreadManagementProviderInstanceDisabledError extends Schema.TaggedError<ThreadManagementProviderInstanceDisabledError>()(
  "ThreadManagementProviderInstanceDisabledError",
  {
    projectId: ProjectId,
    instanceId: ProviderInstanceId,
  },
) {
  override get message(): string {
    return `Provider instance "${this.instanceId}" is disabled for project ${this.projectId}.`;
  }
}

export class ThreadManagementBackgroundWaitError extends Schema.TaggedError<ThreadManagementBackgroundWaitError>()(
  "ThreadManagementBackgroundWaitError",
  {
    threadId: ThreadId,
    reason: Schema.Literals(["unsupported", "unavailable", "failed", "unmatched"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported":
        return "This provider cannot mark background work as awaited.";
      case "unavailable":
        return "This thread has no live provider session.";
      case "failed":
        return "Failed to update the awaited background work.";
      case "unmatched":
        return "None of these IDs is running background work on this thread, so this request registers no wait for them. If the task already finished, read its output now. Otherwise pass the task ID of a background command or Monitor you started. Subagent, Agent tool, and Workflow runs already keep the thread working until they finish, and delegate_task IDs don't go here either.";
    }
  }
}

export const ThreadManagementError = Schema.Union([
  ThreadManagementThreadNotFoundError,
  ThreadManagementRunNotFoundError,
  ThreadManagementThreadArchivedError,
  ThreadManagementNoSteerableRunError,
  ThreadManagementRunOutputRejectedError,
  ThreadManagementThreadNotInterruptibleError,
  ThreadManagementProjectionLoadError,
  ThreadManagementProjectThreadsListError,
  ThreadManagementDurableRunProjectionError,
  ThreadManagementProviderInstanceDisabledError,
  ThreadManagementWorktreeRestoreError,
]);
export type ThreadManagementError = typeof ThreadManagementError.Type;

type ThreadManagementFailure = ThreadManagementError | Orchestrator.OrchestratorV2Error;

export interface ThreadManagementServiceShape {
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, Orchestrator.OrchestratorV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, Orchestrator.OrchestratorV2Error>;
  readonly ensureLegacyTranscript: (
    threadId: ThreadId,
  ) => Effect.Effect<void, LegacyV1ThreadImporter.LegacyV1ThreadImportError>;
  readonly dispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<
    Orchestrator.OrchestratorV2DispatchResult,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly getThreadHistoryPage: Orchestrator.OrchestratorV2["Service"]["getThreadHistoryPage"];
  readonly getTimelinePage: Orchestrator.OrchestratorV2["Service"]["getTimelinePage"];
  readonly getMessageCount: Orchestrator.OrchestratorV2["Service"]["getMessageCount"];
  readonly getRunCount: Orchestrator.OrchestratorV2["Service"]["getRunCount"];
  readonly getMessagesById: Orchestrator.OrchestratorV2["Service"]["getMessagesById"];
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2GetTurnItemResult, Orchestrator.OrchestratorV2Error>;
  readonly getThreadRecords: Orchestrator.OrchestratorV2["Service"]["getThreadRecords"];
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, Orchestrator.OrchestratorV2Error>;
  readonly getCheckpointContext: Orchestrator.OrchestratorV2["Service"]["getCheckpointContext"];
  readonly getThreadSnapshot: Orchestrator.OrchestratorV2["Service"]["getThreadSnapshot"];
  readonly getThreadTranscript: (
    threadId: ThreadId,
  ) => Effect.Effect<
    OrchestrationV2ThreadTranscript,
    Orchestrator.OrchestratorV2Error | ThreadTranscriptTooLargeError,
    ServerEnvironment.ServerEnvironmentIdentity
  >;
  readonly getThreadSnapshotWindow: Orchestrator.OrchestratorV2["Service"]["getThreadSnapshotWindow"];
  readonly getProjectThreadRecords: <K extends ProjectionRecordField>(
    input: { readonly projectId: ProjectId; readonly threadId: ThreadId },
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<
    ProjectionRecords<K>,
    ThreadManagementProjectionLoadError | ThreadManagementThreadNotFoundError
  >;
  readonly getAgentAwarenessSnapshot: Orchestrator.OrchestratorV2["Service"]["getAgentAwarenessSnapshot"];
  readonly getShellSnapshot: (
    options?: Pick<
      ShellSnapshotOptions,
      "location" | "projectId" | "unsettledOnly" | "worktreePath" | "threadIds"
    >,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, Orchestrator.OrchestratorV2Error>;
  readonly listActiveSubagentThreadIds: Orchestrator.OrchestratorV2["Service"]["listActiveSubagentThreadIds"];
  readonly countThreads: Orchestrator.OrchestratorV2["Service"]["countThreads"];
  readonly listActiveShellIndex: Orchestrator.OrchestratorV2["Service"]["listActiveShellIndex"];
  readonly listOlderSettledThreads: Orchestrator.OrchestratorV2["Service"]["listOlderSettledThreads"];
  readonly readShellSnapshot: (
    options?: Pick<ShellSnapshotOptions, "location" | "familyOf" | "worktreePath" | "threadIds">,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, Orchestrator.OrchestratorV2Error>,
    Orchestrator.OrchestratorV2Error
  >;
  readonly getThreadShell: Orchestrator.OrchestratorV2["Service"]["getThreadShell"];
  readonly listThreadDescendantIds: Orchestrator.OrchestratorV2["Service"]["listThreadDescendantIds"];
  readonly listAppOwnedChildThreadIds: Orchestrator.OrchestratorV2["Service"]["listAppOwnedChildThreadIds"];
  readonly getThreadLinkMetadata: Orchestrator.OrchestratorV2["Service"]["getThreadLinkMetadata"];
  readonly getThreadTitles: Orchestrator.OrchestratorV2["Service"]["getThreadTitles"];
  /** Omit `projectId` to list every project's threads. Side chats are never listed. */
  readonly listProjectThreads: (input: {
    readonly projectId?: ProjectId | undefined;
    readonly includeSubagents: boolean;
  }) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, ThreadManagementError>;
  readonly sendToThread: (
    input: ThreadManagementSendInput,
  ) => Effect.Effect<ThreadManagementSendResult, ThreadManagementFailure>;
  readonly hasRunOutputRequest: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, Orchestrator.OrchestratorV2Error>;
  /** Stores what the thread's running turn returns, once it fits the schema that turn declared. */
  readonly submitRunOutput: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly json: string;
  }) => Effect.Effect<{ readonly runId: RunId }, ThreadManagementFailure>;
  readonly assertProviderInstanceEnabled: (input: {
    readonly projectId: ProjectId;
    readonly commandId: CommandId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<void, ThreadManagementProviderInstanceDisabledError>;
  readonly isProviderInstanceEnabledForProject: (input: {
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<boolean>;
  /** Receipt replays start no work; skip enablement checks with the same command id so settings cannot reject accepted retries. */
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
  readonly waitForThread: (
    input: ThreadManagementWaitInput,
  ) => Effect.Effect<ThreadManagementWaitResult, ThreadManagementError>;
  /** Waits for the agent's run and automatic follow-ups before settling.
   * A new user turn or an unsuccessful ending leaves the thread active. */
  readonly settleAfterRun: (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void, ThreadManagementFailure>;
  readonly settleThread: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly byOwnAgent: boolean;
  }) => Effect.Effect<
    { readonly sequence: number } | { readonly settlesWhenTurnEnds: true },
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly interruptThread: (
    input: ThreadManagementInterruptInput,
  ) => Effect.Effect<ThreadManagementInterruptResult, ThreadManagementFailure>;
  readonly stopWorkflow: (
    input: OrchestrationV2StopWorkflowInput,
  ) => Effect.Effect<void, OrchestrationV2StopWorkflowError>;
  /**
   * Kills the thread's agent for a provider that no longer responds, then ends
   * its turn as interrupted. Never kills a process other working threads share.
   */
  readonly forceStopThread: (
    input: OrchestrationV2ForceStopThreadInput,
  ) => Effect.Effect<OrchestrationV2ForceStopThreadResult, OrchestrationV2ForceStopThreadError>;
  readonly awaitBackgroundTasks: (input: {
    readonly threadId: ThreadId;
    readonly taskIds: ReadonlyArray<string>;
    readonly awaited: boolean;
  }) => Effect.Effect<
    { readonly matched: ReadonlyArray<string>; readonly unmatched: ReadonlyArray<string> },
    ThreadManagementBackgroundWaitError
  >;
  readonly stopDelegatedTasks: (input: {
    readonly remoteDispatch?: Orchestrator.OrchestratorV2["Service"]["dispatch"];
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly reason?: string | undefined;
    /** Claim and settle the durable `delegated-tasks.stop` outbox row so no delayed second pass runs. */
    readonly settleOutbox?: boolean;
    /** Tracks already-settled children across retries so previously-idle children are never stopped later. */
    readonly progress?: Orchestrator.DelegatedTasksStopProgress;
  }) => Effect.Effect<
    void,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly getThreadEventSequence: Orchestrator.OrchestratorV2["Service"]["getThreadEventSequence"];
  readonly recoverDelegatedTask: Orchestrator.OrchestratorV2["Service"]["recoverDelegatedTask"];
  readonly cancelDelegatedTask: Orchestrator.OrchestratorV2["Service"]["cancelDelegatedTask"];
  readonly delegatedTaskResultPending: Orchestrator.OrchestratorV2["Service"]["delegatedTaskResultPending"];
  readonly streamStoredEvents: Orchestrator.OrchestratorV2["Service"]["streamStoredEvents"];
  readonly streamStoredEventsFrom: Orchestrator.OrchestratorV2["Service"]["streamStoredEventsFrom"];
  readonly streamDomainEvents: Orchestrator.OrchestratorV2["Service"]["streamDomainEvents"];
}

export class ThreadManagementService extends Context.Service<
  ThreadManagementService,
  ThreadManagementServiceShape
>()("t3/orchestration-v2/ThreadManagementService") {}

export const ACTIVE_RUN_STATUSES = [
  "preparing",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

export function isActiveRun(run: OrchestrationV2Run): boolean {
  return (ACTIVE_RUN_STATUSES as ReadonlyArray<OrchestrationV2Run["status"]>).includes(run.status);
}

export function isTerminalRunStatus(
  status: OrchestrationV2Run["status"],
): status is ThreadManagementTerminalRunStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "rolled_back"
  );
}

export function latestRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  return projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

function latestRestartContinuation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  let current = run;
  for (let hops = 0; hops < runs.length; hops++) {
    const next = runs.find((candidate) => candidate.restartContinuationOfRunId === current.id);
    if (next === undefined) break;
    current = next;
  }
  return current;
}

export function latestActiveRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  return projection.runs
    .filter(isActiveRun)
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

function latestStartedOrExecutedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | undefined {
  return runs
    .filter(
      (candidate) =>
        candidate.status !== "queued" &&
        !(candidate.status === "cancelled" && candidate.startedAt === null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (current, candidate) =>
        current === undefined || candidate.ordinal > current.ordinal ? candidate : current,
      undefined,
    );
}

function latestSteerableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
): OrchestrationV2Run | undefined {
  return projection.runs
    .filter(
      (run) =>
        run.status === "running" &&
        run.activeAttemptId !== null &&
        projection.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
        ),
    )
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

const SETTLE_AFTER_RUN_WAIT_MS = 24 * 60 * 60 * 1_000;
const FORCE_STOP_REASON = "Force stopped by user";
const FORCE_STOP_RELEASE_WAIT = "10 seconds";
const MAX_IDLE_INTERRUPT_RECEIPTS = 4_096;
const DEFAULT_UNPERSISTED_IDLE_OUTCOME_RETRIES = 5;
const DEFAULT_UNPERSISTED_IDLE_OUTCOME_FLUSH_BATCH = 16;
const MAX_UNPERSISTED_IDLE_OUTCOME_RECOVERY_BACKOFF_SHIFT = 6;
const isForceStopThreadError = Schema.is(OrchestrationV2ForceStopThreadError);

const ThreadManagementIdleOutcomeOptions = Context.Reference<{
  readonly maxUnpersistedIdleOutcomes: number;
  readonly maxUnpersistedIdleOutcomeRetries: number;
  readonly maxUnpersistedIdleOutcomeFlushBatch: number;
}>("t3/orchestration-v2/ThreadManagementService/IdleOutcomeOptions", {
  defaultValue: () => ({
    maxUnpersistedIdleOutcomes: MAX_IDLE_INTERRUPT_RECEIPTS,
    maxUnpersistedIdleOutcomeRetries: DEFAULT_UNPERSISTED_IDLE_OUTCOME_RETRIES,
    maxUnpersistedIdleOutcomeFlushBatch: DEFAULT_UNPERSISTED_IDLE_OUTCOME_FLUSH_BATCH,
  }),
});

const make = Effect.gen(function* () {
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const layerScope = yield* Effect.scope;
  const agentScope = yield* AgentScope;
  const legacyImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const capturedProjectAccess = yield* ProjectAccessPolicy.captureOptionalProjectAccessServices();
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const worktreeRestore = yield* ThreadWorktreeRestore;

  const assertProviderInstanceEnabled: ThreadManagementServiceShape["assertProviderInstanceEnabled"] =
    (input) =>
      receipts.getByCommandId(input.commandId).pipe(
        Effect.orElseSucceed(() => Option.none()),
        Effect.flatMap((receipt) =>
          Option.isSome(receipt)
            ? Effect.void
            : ProjectAccessPolicy.loadProjectAccessState(capturedProjectAccess).pipe(
                Effect.mapError(
                  () =>
                    new ThreadManagementProviderInstanceDisabledError({
                      projectId: input.projectId,
                      instanceId: input.instanceId,
                    }),
                ),
                Effect.flatMap(({ settings, bindings }) =>
                  ProjectAccessPolicy.evaluateProjectProviderAccess({
                    settings,
                    bindings,
                    projectId: input.projectId,
                    providerInstanceId: input.instanceId,
                  }).decision === "allow"
                    ? Effect.void
                    : new ThreadManagementProviderInstanceDisabledError({
                        projectId: input.projectId,
                        instanceId: input.instanceId,
                      }),
                ),
              ),
        ),
      );

  const isProviderInstanceEnabledForProject: ThreadManagementServiceShape["isProviderInstanceEnabledForProject"] =
    (input) =>
      ProjectAccessPolicy.loadProjectAccessState(capturedProjectAccess).pipe(
        Effect.map(
          ({ settings, bindings }) =>
            ProjectAccessPolicy.evaluateProjectProviderAccess({
              settings,
              bindings,
              projectId: input.projectId,
              providerInstanceId: input.instanceId,
            }).decision === "allow",
        ),
        Effect.orElseSucceed(() => false),
      );

  const idleOutcomeOptions = yield* ThreadManagementIdleOutcomeOptions;
  const maxUnpersistedIdleOutcomes = Math.max(1, idleOutcomeOptions.maxUnpersistedIdleOutcomes);
  const maxUnpersistedIdleOutcomeRetries = Math.max(
    1,
    idleOutcomeOptions.maxUnpersistedIdleOutcomeRetries,
  );
  const maxUnpersistedIdleOutcomeFlushBatch = Math.max(
    1,
    idleOutcomeOptions.maxUnpersistedIdleOutcomeFlushBatch,
  );
  interface IdleOutcomeRecord {
    readonly threadId: ThreadId;
    readonly status: "accepted" | "rejected";
    readonly error: string | null;
    readonly reserved?: boolean;
    readonly targetRunId?: RunId | null | undefined;
  }
  interface UnpersistedIdleOutcomeEntry extends IdleOutcomeRecord {
    readonly version: number;
    readonly flushAttempts: number;
    readonly lastAttemptSeq: number;
    readonly recoveryFailures: number;
    readonly nextRecoveryPersistSeq: number | null;
  }
  const unpersistedIdleOutcomes = new Map<CommandId, UnpersistedIdleOutcomeEntry>();
  const inFlightNewIdleOutcomes = new Set<CommandId>();
  const persistedIdleOutcomes = new Map<CommandId, IdleOutcomeRecord>();
  let nextUnpersistedOutcomeVersion = 0;
  let nextFlushAttemptSeq = 0;
  let receiptPersistSuccessSeq = 0;
  const noteReceiptPersistSuccess = () => {
    receiptPersistSuccessSeq += 1;
  };
  const isUnpersistedEntryFlushEligible = (
    entry: UnpersistedIdleOutcomeEntry,
    includeExhausted: boolean,
  ) =>
    includeExhausted ||
    entry.flushAttempts < maxUnpersistedIdleOutcomeRetries ||
    (entry.nextRecoveryPersistSeq !== null &&
      receiptPersistSuccessSeq >= entry.nextRecoveryPersistSeq);
  const hasUnpersistedIdleOutcomeCapacity = (commandId: CommandId) =>
    unpersistedIdleOutcomes.has(commandId) ||
    inFlightNewIdleOutcomes.has(commandId) ||
    unpersistedIdleOutcomes.size + inFlightNewIdleOutcomes.size < maxUnpersistedIdleOutcomes;
  // Shares the enclosing interruptThread span while guarding unpersisted idle outcome capacity.
  const withIdleOutcomeSlot = Effect.fnUntraced(function* <A, E, R>(
    commandId: CommandId,
    effect: Effect.Effect<A, E, R>,
  ) {
    if (!hasUnpersistedIdleOutcomeCapacity(commandId)) {
      return yield* new Orchestrator.OrchestratorDispatchError({
        commandId,
        commandType: "run.interrupt",
        cause:
          "Unpersisted idle interrupt outcome buffer is full; retry after receipt storage recovers.",
      });
    }
    const claimed =
      !unpersistedIdleOutcomes.has(commandId) && !inFlightNewIdleOutcomes.has(commandId);
    if (claimed) inFlightNewIdleOutcomes.add(commandId);
    return yield* effect.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (claimed) inFlightNewIdleOutcomes.delete(commandId);
        }),
      ),
    );
  });
  const recordUnpersistedIdleOutcome = (commandId: CommandId, outcome: IdleOutcomeRecord) => {
    inFlightNewIdleOutcomes.delete(commandId);
    const existing = unpersistedIdleOutcomes.get(commandId);
    unpersistedIdleOutcomes.set(commandId, {
      ...outcome,
      version: ++nextUnpersistedOutcomeVersion,
      flushAttempts: existing?.flushAttempts ?? 0,
      lastAttemptSeq: existing?.lastAttemptSeq ?? 0,
      recoveryFailures: existing?.recoveryFailures ?? 0,
      nextRecoveryPersistSeq: existing?.nextRecoveryPersistSeq ?? null,
    });
  };
  const recordPersistedIdleOutcome = (commandId: CommandId, outcome: IdleOutcomeRecord) => {
    inFlightNewIdleOutcomes.delete(commandId);
    unpersistedIdleOutcomes.delete(commandId);
    if (persistedIdleOutcomes.has(commandId)) {
      persistedIdleOutcomes.delete(commandId);
    } else if (persistedIdleOutcomes.size >= MAX_IDLE_INTERRUPT_RECEIPTS) {
      const oldest = persistedIdleOutcomes.keys().next().value;
      if (oldest !== undefined) persistedIdleOutcomes.delete(oldest);
    }
    persistedIdleOutcomes.set(commandId, outcome);
  };

  const hasConflictingIdleRunTarget = (
    explicitRunId: RunId | undefined,
    priorReceipt: Option.Option<CommandReceiptStore.CommandReceiptV2>,
    unpersisted: IdleOutcomeRecord | undefined,
    cached: IdleOutcomeRecord | undefined,
  ): boolean => {
    if (explicitRunId === undefined) return false;
    if (
      Option.isSome(priorReceipt) &&
      CommandReceiptStore.isIdlePendingRemoteStopError(priorReceipt.value.error)
    ) {
      const raw = CommandReceiptStore.parseIdlePendingRemoteStopTarget(priorReceipt.value.error);
      return raw === null || RunId.make(raw) !== explicitRunId;
    }
    if (Option.isSome(priorReceipt)) {
      const finalized = CommandReceiptStore.parseIdleFinalizedTarget(priorReceipt.value.error);
      if (finalized.hasTarget) {
        return finalized.targetRunId === null || finalized.targetRunId !== explicitRunId;
      }
    }
    const knownTarget =
      unpersisted !== undefined
        ? unpersisted.targetRunId
        : cached !== undefined
          ? cached.targetRunId
          : undefined;
    if (knownTarget !== undefined) {
      return knownTarget === null || knownTarget !== explicitRunId;
    }
    return false;
  };

  const commandIdLocks = new Map<
    CommandId,
    { readonly semaphore: Semaphore.Semaphore; users: number }
  >();
  const withCommandIdLock = <A, E, R>(commandId: CommandId, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let entry = commandIdLocks.get(commandId);
      if (entry === undefined) {
        entry = { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        commandIdLocks.set(commandId, entry);
      }
      entry.users += 1;
      const held = entry;
      return held.semaphore
        .withPermits(1)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              held.users -= 1;
              if (held.users === 0 && commandIdLocks.get(commandId) === held) {
                commandIdLocks.delete(commandId);
              }
            }),
          ),
        );
    });

  const readIdleReceipt = Effect.fn("ThreadManagementService.readIdleReceipt")(function* (
    commandId: CommandId,
    threadId: ThreadId,
    commandType = "run.interrupt",
  ) {
    const unpersisted = unpersistedIdleOutcomes.get(commandId);
    if (unpersisted !== undefined && unpersisted.threadId !== threadId) {
      return yield* new Orchestrator.OrchestratorCommandIdConflictError({
        commandId,
        commandType,
        receiptThreadId: unpersisted.threadId,
        commandThreadId: threadId,
      });
    }
    const cached = persistedIdleOutcomes.get(commandId);
    if (cached !== undefined && cached.threadId !== threadId) {
      return yield* new Orchestrator.OrchestratorCommandIdConflictError({
        commandId,
        commandType,
        receiptThreadId: cached.threadId,
        commandThreadId: threadId,
      });
    }
    const existing = yield* receipts.getByCommandId(commandId).pipe(
      Effect.mapError(
        (cause) =>
          new Orchestrator.OrchestratorDispatchError({
            commandId,
            commandType,
            cause,
          }),
      ),
    );
    if (Option.isSome(existing) && existing.value.threadId !== threadId) {
      return yield* new Orchestrator.OrchestratorCommandIdConflictError({
        commandId,
        commandType,
        receiptThreadId: existing.value.threadId,
        commandThreadId: threadId,
      });
    }
    if (Option.isNone(existing)) {
      const projectExisting = yield* receipts.getProjectByCommandId(commandId).pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorDispatchError({
              commandId,
              commandType,
              cause,
            }),
        ),
      );
      if (Option.isSome(projectExisting)) {
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId,
          commandType,
          cause: `Command ID was already used for project command ${projectExisting.value.commandType}.`,
        });
      }
    }
    return existing;
  });

  const persistIdleInterruptReceipt = Effect.fn(
    "ThreadManagementService.persistIdleInterruptReceipt",
  )(function* (
    commandId: CommandId,
    threadId: ThreadId,
    outcome: {
      readonly status: "accepted" | "rejected";
      readonly error: string | null;
      readonly targetRunId?: RunId | null | undefined;
    } = { status: "accepted", error: null },
  ) {
    const acceptedAt = yield* DateTime.now;
    const inserted = yield* receipts
      .insertIfAbsent({
        commandId,
        threadId,
        commandType: "run.interrupt",
        acceptedAt,
        resultSequence: NonNegativeInt.make(0),
        status: outcome.status,
        error: CommandReceiptStore.encodeIdleFinalizedTarget(outcome.targetRunId, outcome.error),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorDispatchError({
              commandId,
              commandType: "run.interrupt",
              cause,
            }),
        ),
      );
    if (!inserted) {
      const existing = yield* readIdleReceipt(commandId, threadId);
      if (Option.isNone(existing)) {
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId,
          commandType: "run.interrupt",
          cause: "Command ID already exists.",
        });
      }
      if (existing.value.commandType !== "run.interrupt") {
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId,
          commandType: "run.interrupt",
          cause: `Command ID was already used for ${existing.value.commandType}.`,
        });
      }
      const finalized = CommandReceiptStore.parseIdleFinalizedTarget(existing.value.error);
      const preservedTargetRunId = finalized.hasTarget
        ? finalized.targetRunId
        : outcome.targetRunId;
      recordPersistedIdleOutcome(commandId, {
        threadId,
        status: existing.value.status,
        error: CommandReceiptStore.normalizePendingStopReceiptError(existing.value.error),
        ...(preservedTargetRunId !== undefined ? { targetRunId: preservedTargetRunId } : {}),
      });
      return;
    }
    noteReceiptPersistSuccess();
    recordPersistedIdleOutcome(commandId, {
      threadId,
      status: outcome.status,
      error: outcome.error,
      ...(outcome.targetRunId !== undefined ? { targetRunId: outcome.targetRunId } : {}),
    });
  });

  const reserveIdleInterruptReceipt = Effect.fn(
    "ThreadManagementService.reserveIdleInterruptReceipt",
  )(function* (commandId: CommandId, threadId: ThreadId, targetRunId: RunId | undefined) {
    const acceptedAt = yield* DateTime.now;
    const inserted = yield* receipts
      .insertIfAbsent({
        commandId,
        threadId,
        commandType: "run.interrupt",
        acceptedAt,
        resultSequence: NonNegativeInt.make(0),
        status: "rejected",
        error: CommandReceiptStore.encodeIdlePendingRemoteStopTarget(targetRunId),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorDispatchError({
              commandId,
              commandType: "run.interrupt",
              cause,
            }),
        ),
      );
    if (inserted) {
      noteReceiptPersistSuccess();
      return;
    }
    const existing = yield* readIdleReceipt(commandId, threadId);
    if (Option.isNone(existing)) {
      return yield* new Orchestrator.OrchestratorDispatchError({
        commandId,
        commandType: "run.interrupt",
        cause: "Command ID already exists.",
      });
    }
    if (existing.value.commandType !== "run.interrupt") {
      return yield* new Orchestrator.OrchestratorDispatchError({
        commandId,
        commandType: "run.interrupt",
        cause: `Command ID was already used for ${existing.value.commandType}.`,
      });
    }
  });

  const finalizeReservedIdleInterruptReceipt = Effect.fn(
    "ThreadManagementService.finalizeReservedIdleInterruptReceipt",
  )(function* (
    commandId: CommandId,
    threadId: ThreadId,
    outcome: {
      readonly status: "accepted" | "rejected";
      readonly error: string | null;
      readonly targetRunId?: RunId | null | undefined;
    },
  ) {
    const acceptedAt = yield* DateTime.now;
    yield* receipts
      .upsert({
        commandId,
        threadId,
        commandType: "run.interrupt",
        acceptedAt,
        resultSequence: NonNegativeInt.make(0),
        status: outcome.status,
        error: CommandReceiptStore.encodeIdleFinalizedTarget(outcome.targetRunId, outcome.error),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorDispatchError({
              commandId,
              commandType: "run.interrupt",
              cause,
            }),
        ),
      );
    noteReceiptPersistSuccess();
    recordPersistedIdleOutcome(commandId, {
      threadId,
      status: outcome.status,
      error: outcome.error,
      ...(outcome.targetRunId !== undefined ? { targetRunId: outcome.targetRunId } : {}),
    });
  });

  const writeIdleOutcome = (
    commandId: CommandId,
    threadId: ThreadId,
    reserved: boolean,
    outcome: {
      readonly status: "accepted" | "rejected";
      readonly error: string | null;
      readonly targetRunId?: RunId | null | undefined;
    },
  ) =>
    reserved
      ? finalizeReservedIdleInterruptReceipt(commandId, threadId, outcome)
      : persistIdleInterruptReceipt(commandId, threadId, outcome);

  let flushingUnpersistedIdleOutcomes = false;
  const flushUnpersistedIdleOutcomesBatch = Effect.fn(
    "ThreadManagementService.flushUnpersistedIdleOutcomes",
  )(function* (excludeCommandId?: CommandId, options?: { readonly includeExhausted?: boolean }) {
    flushingUnpersistedIdleOutcomes = true;
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const includeExhausted = options?.includeExhausted === true;
        const candidates = [...unpersistedIdleOutcomes.entries()]
          .filter(
            ([commandId, entry]) =>
              commandId !== excludeCommandId &&
              !commandIdLocks.has(commandId) &&
              isUnpersistedEntryFlushEligible(entry, includeExhausted),
          )
          .toSorted(
            (left, right) =>
              left[1].lastAttemptSeq - right[1].lastAttemptSeq ||
              left[1].flushAttempts - right[1].flushAttempts,
          )
          .slice(0, maxUnpersistedIdleOutcomeFlushBatch)
          .map(([commandId]) => commandId);
        for (const commandId of candidates) {
          const outcome = yield* withCommandIdLock(
            commandId,
            Effect.gen(function* () {
              const entry = unpersistedIdleOutcomes.get(commandId);
              if (
                entry === undefined ||
                !isUnpersistedEntryFlushEligible(entry, includeExhausted)
              ) {
                return "skip" as const;
              }
              const writeExit = yield* Effect.exit(
                writeIdleOutcome(commandId, entry.threadId, entry.reserved === true, {
                  status: entry.status,
                  error: entry.error,
                  ...(entry.targetRunId !== undefined ? { targetRunId: entry.targetRunId } : {}),
                }),
              );
              if (Exit.isSuccess(writeExit)) return "persisted" as const;
              // Never resurrect or overwrite an entry removed or replaced while writeIdleOutcome yielded.
              const current = unpersistedIdleOutcomes.get(commandId);
              if (current === undefined || current.version !== entry.version) {
                return "failed" as const;
              }
              const nextAttempts = Math.min(
                maxUnpersistedIdleOutcomeRetries,
                current.flushAttempts + 1,
              );
              const transitionedToExhausted =
                current.flushAttempts < maxUnpersistedIdleOutcomeRetries &&
                nextAttempts >= maxUnpersistedIdleOutcomeRetries;
              let recoveryFailures = current.recoveryFailures;
              let nextRecoveryPersistSeq = current.nextRecoveryPersistSeq;
              if (transitionedToExhausted) {
                recoveryFailures = 0;
                nextRecoveryPersistSeq = receiptPersistSuccessSeq + 1;
              } else if (
                nextAttempts >= maxUnpersistedIdleOutcomeRetries &&
                current.nextRecoveryPersistSeq !== null &&
                receiptPersistSuccessSeq >= current.nextRecoveryPersistSeq
              ) {
                recoveryFailures = current.recoveryFailures + 1;
                const backoff =
                  2 **
                  Math.min(MAX_UNPERSISTED_IDLE_OUTCOME_RECOVERY_BACKOFF_SHIFT, recoveryFailures);
                nextRecoveryPersistSeq = receiptPersistSuccessSeq + backoff;
              }
              unpersistedIdleOutcomes.set(commandId, {
                ...current,
                flushAttempts: nextAttempts,
                lastAttemptSeq: ++nextFlushAttemptSeq,
                recoveryFailures,
                nextRecoveryPersistSeq,
              });
              if (transitionedToExhausted) {
                yield* Effect.logWarning(
                  "Pausing opportunistic write-back for unpersisted idle interrupt outcome after retries exhausted",
                  {
                    commandId,
                    threadId: current.threadId,
                    attempts: nextAttempts,
                    cause: writeExit.cause,
                  },
                );
              }
              return "failed" as const;
            }),
          );
          // Stop this pass after a persistence error so one outage does not burn every entry's retries.
          if (outcome === "failed") break;
        }
      }),
      Effect.sync(() => {
        flushingUnpersistedIdleOutcomes = false;
      }),
    );
  });

  const flushUnpersistedIdleOutcomes = (
    excludeCommandId?: CommandId,
    options?: { readonly includeExhausted?: boolean },
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (flushingUnpersistedIdleOutcomes || unpersistedIdleOutcomes.size === 0) {
        return Effect.void;
      }
      const includeExhausted = options?.includeExhausted === true;
      if (
        ![...unpersistedIdleOutcomes.values()].some((entry) =>
          isUnpersistedEntryFlushEligible(entry, includeExhausted),
        )
      ) {
        return Effect.void;
      }
      return flushUnpersistedIdleOutcomesBatch(excludeCommandId, options);
    });

  const hasReceipt: ThreadManagementServiceShape["hasReceipt"] = (commandId) =>
    flushUnpersistedIdleOutcomes().pipe(
      Effect.andThen(receipts.getByCommandId(commandId)),
      Effect.orElseSucceed(() => Option.none()),
      Effect.map(Option.isSome),
    );

  const enforceDispatchModeLimitUnderLock = Effect.fn(
    "ThreadManagementService.enforceDispatchModeLimitUnderLock",
  )(function* (
    commandId: CommandId,
    thread: { readonly id: ThreadId } & Partial<{
      readonly runtimeMode: string;
      readonly interactionMode: string;
    }>,
  ) {
    const rawLimit = yield* DispatchModeLimit;
    if (rawLimit === undefined) return;
    const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
    const limit = narrowToCeiling(
      rawLimit,
      maxRuntimeMode === undefined
        ? undefined
        : { organization: serverSettings.managedPolicy?.organization ?? "", maxRuntimeMode },
    );
    if (limit === undefined) return;
    let runtimeMode = typeof thread.runtimeMode === "string" ? thread.runtimeMode : undefined;
    let interactionMode =
      typeof thread.interactionMode === "string" ? thread.interactionMode : undefined;
    if (runtimeMode === undefined || interactionMode === undefined) {
      const shell = yield* Effect.suspend(() => orchestrator.getThreadShell(thread.id)).pipe(
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (shell !== null) {
        runtimeMode = shell.runtimeMode;
        interactionMode = shell.interactionMode;
      }
    }
    if (runtimeMode === undefined || interactionMode === undefined) return;
    const modes = {
      runtimeMode: runtimeMode as typeof limit.runtimeMode,
      interactionMode: interactionMode as typeof limit.interactionMode,
    };
    const exceeded = exceededDispatchModeLimit(limit, modes);
    if (exceeded === undefined) return;
    const refusal = {
      threadId: thread.id,
      mode: exceeded,
      runtimeMode: modes.runtimeMode,
      interactionMode: modes.interactionMode,
    };
    if (rawLimit.refused !== undefined) yield* Ref.set(rawLimit.refused, refusal);
    return yield* new Orchestrator.OrchestratorThreadAboveModeLimitError({
      commandId,
      ...refusal,
    });
  });

  const finalizeIdleInterruptOnce = (params: {
    readonly projectId: ProjectId;
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly expectedRunId: RunId | null | undefined;
    readonly requestedRunId?: RunId | undefined;
  }) =>
    threadDispatch.withLock(
      params.threadId,
      Effect.uninterruptible(
        Effect.gen(function* () {
          const recordIdleRemoteStop = (
            runId: RunId | null,
            status: OrchestrationV2RemoteStopStatus,
          ) =>
            Object.prototype.hasOwnProperty.call(orchestrator, "recordRemoteStopStatus") &&
            orchestrator.recordRemoteStopStatus !== undefined
              ? orchestrator
                  .recordRemoteStopStatus({
                    threadId: params.threadId,
                    runId: runId ?? undefined,
                    status,
                  })
                  .pipe(
                    Effect.tapError((cause) =>
                      Effect.logWarning("Failed to persist idle remote stop status", {
                        threadId: params.threadId,
                        commandId: params.commandId,
                        state: status.state,
                        cause,
                      }),
                    ),
                    Effect.mapError(
                      (cause) =>
                        new Orchestrator.OrchestratorDispatchError({
                          commandId: params.commandId,
                          commandType: "run.interrupt",
                          cause,
                        }),
                    ),
                  )
              : Effect.void;
          const existing = yield* readIdleReceipt(params.commandId, params.threadId);
          const unpersisted = unpersistedIdleOutcomes.get(params.commandId);
          const cached = persistedIdleOutcomes.get(params.commandId);
          if (
            params.expectedRunId !== undefined &&
            params.expectedRunId !== null &&
            hasConflictingIdleRunTarget(params.expectedRunId, existing, unpersisted, cached)
          ) {
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: params.commandId,
              commandType: "run.interrupt",
              cause: "Conflicting command receipt already exists.",
            });
          }
          if (Option.isSome(existing)) {
            if (existing.value.commandType !== "run.interrupt") {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: params.commandId,
                commandType: "run.interrupt",
                cause: `Command ID was already used for ${existing.value.commandType}.`,
              });
            }
            if (CommandReceiptStore.isIdlePendingRemoteStopError(existing.value.error)) {
              const rawReservedRunId = CommandReceiptStore.parseIdlePendingRemoteStopTarget(
                existing.value.error,
              );
              const reservedRunId = rawReservedRunId !== null ? RunId.make(rawReservedRunId) : null;
              if (unpersisted !== undefined) {
                yield* finalizeReservedIdleInterruptReceipt(params.commandId, params.threadId, {
                  status: unpersisted.status,
                  error: unpersisted.error,
                  targetRunId: unpersisted.targetRunId ?? reservedRunId,
                });
                if (unpersisted.status === "rejected") {
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: params.commandId,
                    commandType: "run.interrupt",
                    cause: unpersisted.error ?? "Command rejected",
                  });
                }
                return;
              }
              return yield* withIdleOutcomeSlot(
                params.commandId,
                Effect.gen(function* () {
                  const currentTarget = yield* getProjectThreadRecords(
                    { projectId: params.projectId, threadId: params.threadId },
                    ["runs", "providerTurns"],
                  );
                  yield* enforceDispatchModeLimitUnderLock(params.commandId, currentTarget.thread);
                  const activeNow = latestActiveRun(currentTarget);
                  const currentLatestStartedRun = latestStartedOrExecutedRun(currentTarget.runs);
                  const remoteRoutes =
                    sessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes
                      ? sessions.remoteRoutes
                      : undefined;
                  const pendingOwner = remoteRoutes?.getIdleStopOwnerRunId(params.threadId);
                  const targetMatchesReservation =
                    reservedRunId !== null
                      ? currentLatestStartedRun?.id === reservedRunId &&
                        (params.expectedRunId === undefined ||
                          params.expectedRunId === reservedRunId)
                      : currentLatestStartedRun === undefined && params.expectedRunId === undefined;
                  if (
                    activeNow === undefined &&
                    targetMatchesReservation &&
                    remoteRoutes !== undefined &&
                    (pendingOwner === reservedRunId || pendingOwner === null) &&
                    remoteRoutes.hasIdleStopTarget(params.threadId, reservedRunId ?? undefined)
                  ) {
                    const remoteStop = yield* RemoteBinding.prepareIdleRemoteStopEffect(
                      remoteRoutes,
                      params.threadId,
                      reservedRunId ?? undefined,
                    );
                    if (remoteStop === undefined || remoteStop.confirmed) {
                      if (remoteStop !== undefined) {
                        const confirmedAt = yield* DateTime.now;
                        yield* recordIdleRemoteStop(reservedRunId, {
                          state: "remote_terminal_confirmed",
                          needsAttention: false,
                          runId: reservedRunId,
                          writerLockHolderThreadId: remoteRoutes.getWriterLockHolder(
                            params.threadId,
                          ),
                          detail: null,
                          updatedAt: DateTime.formatIso(confirmedAt),
                        });
                      }
                      recordUnpersistedIdleOutcome(params.commandId, {
                        threadId: params.threadId,
                        status: "accepted",
                        error: null,
                        reserved: true,
                        targetRunId: reservedRunId,
                      });
                      yield* finalizeReservedIdleInterruptReceipt(
                        params.commandId,
                        params.threadId,
                        {
                          status: "accepted",
                          error: null,
                          targetRunId: reservedRunId,
                        },
                      );
                      return;
                    }
                    const detail =
                      remoteStop.detail ??
                      "Remote runner did not confirm that running jobs stopped.";
                    const unknownAt = yield* DateTime.now;
                    yield* recordIdleRemoteStop(reservedRunId, {
                      state: "remote_state_unknown",
                      needsAttention: true,
                      runId: reservedRunId,
                      writerLockHolderThreadId: remoteRoutes.getWriterLockHolder(params.threadId),
                      detail,
                      updatedAt: DateTime.formatIso(unknownAt),
                    });
                    recordUnpersistedIdleOutcome(params.commandId, {
                      threadId: params.threadId,
                      status: "rejected",
                      error: detail,
                      reserved: true,
                      targetRunId: reservedRunId,
                    });
                    yield* finalizeReservedIdleInterruptReceipt(params.commandId, params.threadId, {
                      status: "rejected",
                      error: detail,
                      targetRunId: reservedRunId,
                    });
                    return yield* new Orchestrator.OrchestratorDispatchError({
                      commandId: params.commandId,
                      commandType: "run.interrupt",
                      cause: detail,
                    });
                  }
                  if (
                    activeNow === undefined &&
                    targetMatchesReservation &&
                    remoteRoutes !== undefined &&
                    !remoteRoutes.hasActiveRoute(params.threadId) &&
                    remoteRoutes.hasConfirmedStop(params.threadId, (ownerRunId) =>
                      reservedRunId === null
                        ? ownerRunId === undefined
                        : ownerRunId === undefined || ownerRunId === reservedRunId,
                    )
                  ) {
                    const confirmedAt = yield* DateTime.now;
                    yield* recordIdleRemoteStop(reservedRunId, {
                      state: "remote_terminal_confirmed",
                      needsAttention: false,
                      runId: reservedRunId,
                      writerLockHolderThreadId: remoteRoutes.getWriterLockHolder(params.threadId),
                      detail: null,
                      updatedAt: DateTime.formatIso(confirmedAt),
                    });
                    recordUnpersistedIdleOutcome(params.commandId, {
                      threadId: params.threadId,
                      status: "accepted",
                      error: null,
                      reserved: true,
                      targetRunId: reservedRunId,
                    });
                    yield* finalizeReservedIdleInterruptReceipt(params.commandId, params.threadId, {
                      status: "accepted",
                      error: null,
                      targetRunId: reservedRunId,
                    });
                    return;
                  }
                  const detail = "Remote runner did not confirm that running jobs stopped.";
                  if (
                    activeNow === undefined &&
                    targetMatchesReservation &&
                    !(
                      currentTarget.thread.remoteStopStatus?.state ===
                        "remote_terminal_confirmed" &&
                      currentTarget.thread.remoteStopStatus.runId === reservedRunId
                    )
                  ) {
                    const unknownAt = yield* DateTime.now;
                    const priorStatus = currentTarget.thread.remoteStopStatus;
                    yield* recordIdleRemoteStop(reservedRunId, {
                      state: "remote_state_unknown",
                      needsAttention: true,
                      runId: reservedRunId,
                      writerLockHolderThreadId:
                        remoteRoutes?.getWriterLockHolder(params.threadId) ??
                        (priorStatus?.runId === reservedRunId
                          ? (priorStatus.writerLockHolderThreadId ?? null)
                          : null),
                      detail,
                      updatedAt: DateTime.formatIso(unknownAt),
                    });
                  }
                  recordUnpersistedIdleOutcome(params.commandId, {
                    threadId: params.threadId,
                    status: "rejected",
                    error: detail,
                    reserved: true,
                    targetRunId: reservedRunId,
                  });
                  yield* finalizeReservedIdleInterruptReceipt(params.commandId, params.threadId, {
                    status: "rejected",
                    error: detail,
                    targetRunId: reservedRunId,
                  });
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: params.commandId,
                    commandType: "run.interrupt",
                    cause: detail,
                  });
                }),
              );
            }
            const normalizedError = CommandReceiptStore.normalizePendingStopReceiptError(
              existing.value.error,
            );
            recordPersistedIdleOutcome(params.commandId, {
              threadId: params.threadId,
              status: existing.value.status,
              error: normalizedError,
              ...(cached?.targetRunId !== undefined ? { targetRunId: cached.targetRunId } : {}),
            });
            if (existing.value.status === "rejected") {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: params.commandId,
                commandType: "run.interrupt",
                cause: normalizedError ?? "Command rejected",
              });
            }
            return;
          }
          if (unpersisted !== undefined) {
            yield* writeIdleOutcome(
              params.commandId,
              params.threadId,
              unpersisted.reserved === true,
              {
                status: unpersisted.status,
                error: unpersisted.error,
                ...(unpersisted.targetRunId !== undefined
                  ? { targetRunId: unpersisted.targetRunId }
                  : {}),
              },
            );
            if (unpersisted.status === "rejected") {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: params.commandId,
                commandType: "run.interrupt",
                cause: unpersisted.error ?? "Command rejected",
              });
            }
            return;
          }
          if (cached !== undefined) {
            yield* persistIdleInterruptReceipt(params.commandId, params.threadId, {
              status: cached.status,
              error: cached.error,
              ...(cached.targetRunId !== undefined ? { targetRunId: cached.targetRunId } : {}),
            });
            if (cached.status === "rejected") {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: params.commandId,
                commandType: "run.interrupt",
                cause: cached.error ?? "Command rejected",
              });
            }
            return;
          }
          yield* withIdleOutcomeSlot(
            params.commandId,
            Effect.gen(function* () {
              const currentTarget = yield* getProjectThreadRecords(
                { projectId: params.projectId, threadId: params.threadId },
                ["runs", "providerTurns"],
              );
              yield* enforceDispatchModeLimitUnderLock(params.commandId, currentTarget.thread);
              const activeNow = latestActiveRun(currentTarget);
              if (activeNow !== undefined) {
                const targetRunId = params.requestedRunId ?? activeNow.id;
                recordUnpersistedIdleOutcome(params.commandId, {
                  threadId: params.threadId,
                  status: "accepted",
                  error: null,
                  targetRunId,
                });
                yield* persistIdleInterruptReceipt(params.commandId, params.threadId, {
                  status: "accepted",
                  error: null,
                  targetRunId,
                });
                return;
              }
              const currentLatestStartedRun = latestStartedOrExecutedRun(currentTarget.runs);
              const remoteRoutes =
                sessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes
                  ? sessions.remoteRoutes
                  : undefined;
              if (
                remoteRoutes !== undefined &&
                params.expectedRunId !== null &&
                (params.expectedRunId === undefined ||
                  currentLatestStartedRun?.id === params.expectedRunId) &&
                remoteRoutes.hasIdleStopTarget(params.threadId, params.expectedRunId)
              ) {
                const targetRunId =
                  remoteRoutes.getIdleStopOwnerRunId(params.threadId) ??
                  currentLatestStartedRun?.id ??
                  undefined;
                const recordedTargetRunId = params.requestedRunId ?? targetRunId ?? null;
                yield* reserveIdleInterruptReceipt(
                  params.commandId,
                  params.threadId,
                  params.requestedRunId ?? targetRunId,
                );
                const remoteStop = yield* RemoteBinding.prepareIdleRemoteStopEffect(
                  remoteRoutes,
                  params.threadId,
                  params.expectedRunId,
                );
                if (remoteStop !== undefined && !remoteStop.confirmed) {
                  const detail =
                    remoteStop.detail ?? "Remote runner did not confirm that running jobs stopped.";
                  const unknownAt = yield* DateTime.now;
                  yield* recordIdleRemoteStop(recordedTargetRunId, {
                    state: "remote_state_unknown",
                    needsAttention: true,
                    runId: recordedTargetRunId,
                    writerLockHolderThreadId: remoteRoutes.getWriterLockHolder(params.threadId),
                    detail,
                    updatedAt: DateTime.formatIso(unknownAt),
                  });
                  recordUnpersistedIdleOutcome(params.commandId, {
                    threadId: params.threadId,
                    status: "rejected",
                    error: detail,
                    reserved: true,
                    targetRunId: recordedTargetRunId,
                  });
                  yield* finalizeReservedIdleInterruptReceipt(params.commandId, params.threadId, {
                    status: "rejected",
                    error: detail,
                    targetRunId: recordedTargetRunId,
                  });
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: params.commandId,
                    commandType: "run.interrupt",
                    cause: detail,
                  });
                }
                if (remoteStop !== undefined && remoteStop.confirmed) {
                  const confirmedAt = yield* DateTime.now;
                  yield* recordIdleRemoteStop(recordedTargetRunId, {
                    state: "remote_terminal_confirmed",
                    needsAttention: false,
                    runId: recordedTargetRunId,
                    writerLockHolderThreadId: remoteRoutes.getWriterLockHolder(params.threadId),
                    detail: null,
                    updatedAt: DateTime.formatIso(confirmedAt),
                  });
                }
                recordUnpersistedIdleOutcome(params.commandId, {
                  threadId: params.threadId,
                  status: "accepted",
                  error: null,
                  reserved: true,
                  targetRunId: recordedTargetRunId,
                });
                yield* finalizeReservedIdleInterruptReceipt(params.commandId, params.threadId, {
                  status: "accepted",
                  error: null,
                  targetRunId: recordedTargetRunId,
                });
                return;
              }
              const idleTargetRunId =
                params.requestedRunId ??
                (params.expectedRunId !== null ? params.expectedRunId : undefined) ??
                currentLatestStartedRun?.id ??
                null;
              recordUnpersistedIdleOutcome(params.commandId, {
                threadId: params.threadId,
                status: "accepted",
                error: null,
                targetRunId: idleTargetRunId,
              });
              yield* persistIdleInterruptReceipt(params.commandId, params.threadId, {
                status: "accepted",
                error: null,
                targetRunId: idleTargetRunId,
              });
            }),
          );
        }),
      ),
    );

  const ensureLegacyTranscript = Effect.fn(
    "orchestrationV2.threadManagement.ensureLegacyTranscript",
    { attributes: routineSpan },
  )(function* (threadId: ThreadId) {
    yield* legacyImporter.ensureTranscript(threadId).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Unable to hydrate migrated v1 thread transcript", {
          threadId,
          cause,
        }),
      ),
    );
  });

  const ensureProjectionTranscript = (threadId: ThreadId) =>
    ensureLegacyTranscript(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new Orchestrator.OrchestratorProjectionError({
            threadId,
            cause,
          }),
      ),
    );

  const ensureCommandTranscripts = Effect.fn(
    "orchestrationV2.threadManagement.ensureCommandTranscripts",
  )(function* (command: OrchestrationV2ServerCommand) {
    yield* Effect.forEach(
      existingThreadIdsForCommand(command),
      (threadId) => ensureLegacyTranscript(threadId),
      { discard: true },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new Orchestrator.OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );
  });

  const getThreadProjection: ThreadManagementServiceShape["getThreadProjection"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadProjection(threadId)),
    );

  const getCheckpointContext: ThreadManagementServiceShape["getCheckpointContext"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getCheckpointContext(threadId)),
    );

  const getThreadSnapshot: ThreadManagementServiceShape["getThreadSnapshot"] = (threadId) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadSnapshot(threadId)),
    );
  // Full-thread exports can otherwise hold every SQLite reader and stall ordinary thread opens.
  const transcriptExportPermits = yield* Semaphore.make(2);
  const getThreadTranscript = Effect.fn("orchestrationV2.threadManagement.getThreadTranscript")(
    function* (threadId: ThreadId) {
      yield* ensureProjectionTranscript(threadId);
      const byteFloor = yield* orchestrator.getTranscriptByteFloor(
        threadId,
        PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      );
      if (byteFloor > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        return yield* new ThreadTranscriptTooLargeError({ threadId });
      }
      const { projection } = yield* orchestrator.getThreadSnapshot(threadId);
      const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
      const transcript = {
        threadId: projection.thread.id,
        title: projection.thread.title,
        updatedAt: projection.updatedAt,
        items: projection.visibleTurnItems,
      };
      let sizeBytes = Buffer.byteLength(
        threadTranscriptHeader(yield* environment.getEnvironmentId, transcript),
        "utf8",
      );
      if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
        return yield* new ThreadTranscriptTooLargeError({ threadId });
      }
      for (const row of transcript.items) {
        sizeBytes += projectedRowEncodedBytes(row) + 1;
        if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
          return yield* new ThreadTranscriptTooLargeError({ threadId });
        }
      }
      return transcript;
    },
    transcriptExportPermits.withPermits(1),
    Effect.provideService(PrivateThreadAudience, false),
  );
  const getThreadSnapshotWindow: ThreadManagementServiceShape["getThreadSnapshotWindow"] = (
    threadId,
    options,
  ) =>
    ensureProjectionTranscript(threadId).pipe(
      Effect.andThen(orchestrator.getThreadSnapshotWindow(threadId, options)),
    );

  const assertDispatchTargetEnabled = (command: OrchestrationV2ServerCommand) => {
    switch (command.type) {
      case "thread.fork":
        return orchestrator.getThreadRecords(command.sourceThreadId, []).pipe(
          Effect.flatMap((source) =>
            assertProviderInstanceEnabled({
              projectId: source.thread.projectId,
              commandId: command.commandId,
              instanceId: source.thread.modelSelection.instanceId,
            }),
          ),
        );
      case "thread.metadata.update":
        return command.continuation === undefined
          ? Effect.void
          : orchestrator.getThreadRecords(command.threadId, []).pipe(
              Effect.flatMap((projection) =>
                assertProviderInstanceEnabled({
                  projectId: projection.thread.projectId,
                  commandId: command.commandId,
                  instanceId: projection.thread.modelSelection.instanceId,
                }),
              ),
            );
      case "message.dispatch":
        return orchestrator.getThreadRecords(command.threadId, []).pipe(
          Effect.flatMap((projection) =>
            assertProviderInstanceEnabled({
              projectId: projection.thread.projectId,
              commandId: command.commandId,
              instanceId: (command.modelSelection ?? projection.thread.modelSelection).instanceId,
            }),
          ),
        );
      case "delegated_task.request":
        return orchestrator.getThreadRecords(command.parentThreadId, []).pipe(
          Effect.flatMap((parent) =>
            assertProviderInstanceEnabled({
              projectId: command.targetProjectId ?? parent.thread.projectId,
              commandId: command.commandId,
              instanceId: command.modelSelection.instanceId,
            }),
          ),
        );
      case "prepared-run.release":
      case "prepared-run.retry":
        return orchestrator
          .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
          .pipe(
            Effect.flatMap((projection) => {
              const run = projection.runs.find((candidate) => candidate.id === command.runId);
              return run === undefined
                ? Effect.void
                : assertProviderInstanceEnabled({
                    projectId: projection.thread.projectId,
                    commandId: command.commandId,
                    instanceId: run.providerInstanceId,
                  });
            }),
          );
      default:
        return Effect.void;
    }
  };

  const dispatchInner: ThreadManagementServiceShape["dispatch"] = (command) => {
    const core = ensureCommandTranscripts(command).pipe(
      Effect.andThen(assertDispatchTargetEnabled(command)),
      Effect.andThen(orchestrator.dispatch(command)),
    );
    if (command.type === "run.interrupt" || command.type === "queued-run.cancel") {
      return withCommandIdLock(
        command.commandId,
        Effect.gen(function* () {
          const prior = yield* readIdleReceipt(command.commandId, command.threadId, command.type);
          const unpersisted = unpersistedIdleOutcomes.get(command.commandId);
          const cached = persistedIdleOutcomes.get(command.commandId);
          if (
            command.type === "run.interrupt" &&
            hasConflictingIdleRunTarget(command.runId, prior, unpersisted, cached)
          ) {
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Conflicting command receipt already exists.",
            });
          }
          if (unpersisted !== undefined) {
            if (command.type !== "run.interrupt" || unpersisted.status === "rejected") {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: unpersisted.error ?? "Command ID was already settled while idle.",
              });
            }
            yield* writeIdleOutcome(
              command.commandId,
              command.threadId,
              (Option.isSome(prior) &&
                CommandReceiptStore.isIdlePendingRemoteStopError(prior.value.error)) ||
                unpersisted.reserved === true,
              {
                status: "accepted",
                error: null,
                ...(unpersisted.targetRunId !== undefined
                  ? { targetRunId: unpersisted.targetRunId }
                  : {}),
              },
            );
            return { sequence: NonNegativeInt.make(0), storedEvents: [] };
          }
          if (Option.isSome(prior)) {
            if (prior.value.commandType !== command.type) {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: `Command ID was already used for ${prior.value.commandType}.`,
              });
            }
            if (
              prior.value.status === "rejected" &&
              !CommandReceiptStore.isOrchestratorPendingRemoteStopError(prior.value.error)
            ) {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause:
                  CommandReceiptStore.normalizePendingStopReceiptError(prior.value.error) ??
                  "Command rejected",
              });
            }
            if (prior.value.status === "accepted" && Number(prior.value.resultSequence) === 0) {
              return { sequence: NonNegativeInt.make(0), storedEvents: [] };
            }
          }
          return yield* core;
        }),
      );
    }
    return core;
  };

  const dispatch: ThreadManagementServiceShape["dispatch"] = (command) =>
    flushUnpersistedIdleOutcomes(command.commandId).pipe(
      Effect.andThen(dispatchInner(command)),
      Effect.tap((result) =>
        Effect.sync(() => {
          if ((result?.storedEvents?.length ?? 0) > 0 || Number(result?.sequence ?? 0) > 0) {
            noteReceiptPersistSuccess();
          }
        }),
      ),
    );

  const getProjectThreadRecords: ThreadManagementServiceShape["getProjectThreadRecords"] = (
    input,
    fields,
    filter,
  ) =>
    ensureProjectionTranscript(input.threadId).pipe(
      Effect.andThen(orchestrator.getThreadRecords(input.threadId, fields, filter)),
      Effect.mapError(
        (cause) =>
          new ThreadManagementProjectionLoadError({
            projectId: input.projectId,
            threadId: input.threadId,
            cause,
          }),
      ),
      Effect.filterOrFail(
        (projection) =>
          projection.thread.projectId === input.projectId && projection.thread.deletedAt === null,
        (_projection) =>
          new ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );

  const listProjectThreads: ThreadManagementServiceShape["listProjectThreads"] = (input) =>
    orchestrator.listActiveThreads(input.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadManagementProjectThreadsListError({
            projectId: input.projectId,
            cause,
          }),
      ),
      Effect.map((threads) =>
        threads
          .filter((thread) =>
            input.includeSubagents
              ? thread.lineage.sideChat !== true
              : isListedThreadLineage(thread.lineage) && !isDelegatedAppThread(thread),
          )
          .toSorted(
            (left, right) =>
              DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
              right.id.localeCompare(left.id),
          ),
      ),
    );

  const sendToThread: ThreadManagementServiceShape["sendToThread"] = Effect.fn(
    "ThreadManagementService.sendToThread",
  )(function* (input) {
    const target = yield* getProjectThreadRecords(input, ["runs", "providerTurns"]);
    if (target.thread.archivedAt !== null) {
      return yield* new ThreadManagementThreadArchivedError({
        threadId: input.threadId,
      });
    }
    const schemaProblem =
      input.outputSchema === undefined ? null : outputRequestProblem(input.outputSchema, input);
    if (schemaProblem !== null) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: schemaProblem,
      });
    }
    const steerableRun = latestSteerableRun(target);
    // A fresh send, or one that asks for a result, never joins a running turn.
    const mode =
      (input.freshContext || input.outputSchema !== undefined || input.localWorkspaceOnly) &&
      (input.mode === "steer" || input.mode === "restart")
        ? "queue"
        : input.mode;
    const explicitSteer = mode === "steer" || mode === "restart";
    const missingSteeringTarget = explicitSteer && steerableRun === undefined;
    // A command receipt outlives its target turn. Dispatch validates and replays it.
    if (missingSteeringTarget && !(yield* hasReceipt(input.commandId))) {
      return yield* new ThreadManagementNoSteerableRunError({
        threadId: input.threadId,
        mode,
      });
    }

    let dispatchMode: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" }
    >["dispatchMode"];
    if ((explicitSteer || mode === "auto") && steerableRun !== undefined) {
      dispatchMode = {
        type: mode === "restart" ? "restart_active" : "steer_active",
        targetRunId: steerableRun.id,
      };
    } else {
      dispatchMode = {
        type: mode === "queue" ? "queue_after_active" : "start_immediately",
      };
    }

    // Turn start would fail on its own after the send reported success; a replay keeps its answer.
    // A live steer and a receipt replay without a target turn need no workspace.
    if (!missingSteeringTarget && dispatchMode.type !== "steer_active") {
      const dispatchLimit = yield* DispatchModeLimit;
      const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
      const targetRunRestricted =
        dispatchMode.type === "restart_active" && steerableRun?.projectCommandsRestricted === true;
      const restoreProjectCommands: TaskFolders.ProjectCommandsNow =
        targetRunRestricted ||
        (dispatchLimit !== undefined &&
          (dispatchLimit.runtimeMode !== "full-access" ||
            dispatchLimit.interactionMode !== "default"))
          ? "request-not-permitted"
          : input.createdBy === "agent"
            ? Effect.gen(function* () {
                const askerId = input.senderThreadId ?? target.thread.id;
                const asker = yield* orchestrator.getThreadShell(askerId).pipe(
                  Effect.map((shell) =>
                    shell === null || shell.deletedAt !== null ? null : shell,
                  ),
                  Effect.orElseSucceed(() => null),
                );
                const linkOrigin =
                  asker?.linkOrigin !== undefined && linkOriginIsFenced(asker.linkOrigin)
                    ? asker.linkOrigin
                    : target.thread.linkOrigin;
                return TaskFolders.projectCommandsForAgent(
                  linkOrigin,
                  asker ?? { runtimeMode: "approval-required", interactionMode: "default" },
                  maxRuntimeMode,
                );
              })
            : TaskFolders.projectCommandsForLink(target.thread.linkOrigin);
      yield* worktreeRestore
        .restore(target.thread, { projectCommands: restoreProjectCommands })
        .pipe(
          Effect.catch((cause) =>
            hasReceipt(input.commandId).pipe(
              Effect.flatMap((replay) =>
                replay
                  ? Effect.void
                  : Effect.fail(
                      new ThreadManagementWorktreeRestoreError({ threadId: input.threadId, cause }),
                    ),
              ),
            ),
          ),
        );
    }

    const dispatched = yield* dispatch({
      type: "message.dispatch",
      commandId: input.commandId,
      threadId: input.threadId,
      messageId: input.messageId,
      ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
      ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
      ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
      ...(input.workflowOwner === undefined ? {} : { workflowOwner: input.workflowOwner }),
      ...(input.taskRole === undefined ? {} : { taskRole: input.taskRole }),
      text: input.text,
      attachments: input.attachments,
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
      ...(input.localWorkspaceOnly ? { localWorkspaceOnly: true } : {}),
      dispatchMode,
      ...(mode === "auto" ? { deliveryIntent: "auto" } : {}),
      ...(mode === "queue" ? { explicitQueue: true as const } : {}),
      createdBy: input.createdBy,
      creationSource: input.creationSource,
    });
    const projection = yield* getProjectThreadRecords(input, ["runs", "messages", "turnItems"], {
      messageIds: [input.messageId],
      turnItemTypes: ["user_message"],
    });
    const message = projection.messages.find((candidate) => candidate.id === input.messageId);
    const run =
      message?.runId === null || message?.runId === undefined
        ? undefined
        : projection.runs.find((candidate) => candidate.id === message.runId);
    const turnItem =
      projection.turnItems.find(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
          candidate.type === "user_message" && candidate.messageId === input.messageId,
      ) ?? null;
    if (
      message === undefined ||
      run === undefined ||
      (turnItem === null && run.status !== "queued")
    ) {
      return yield* new ThreadManagementDurableRunProjectionError({
        threadId: input.threadId,
        messageId: input.messageId,
      });
    }
    // A provider without interrupt-and-restart stops the turn and runs the
    // restart as the next turn. Read from this command's own events, so a replay agrees.
    const restartedAsNextTurn =
      mode === "restart" &&
      dispatched.storedEvents.some(
        ({ event }) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "run_interrupt_request" &&
          event.payload.runId !== run.id,
      );
    const delivery: ThreadManagementSendResult["delivery"] = restartedAsNextTurn
      ? "restarted"
      : turnItem === null || turnItem.inputIntent === "queued_turn"
        ? "queued"
        : turnItem.inputIntent === "turn_start"
          ? "started"
          : mode === "restart"
            ? "restarted"
            : "steered";
    return { dispatch: dispatched, projection, message, run, turnItem, delivery };
  });

  const runForOutput = Effect.fn("ThreadManagementService.runForOutput")(function* (
    threadId: ThreadId,
    records: Pick<OrchestrationV2ThreadProjection, "runs">,
  ) {
    const active = latestActiveRun(records);
    if (active === undefined || active.outputSchema !== undefined) return active;
    // A turn that ended without its result can still owe it in a later turn.
    const asked = records.runs
      .filter(
        (candidate) =>
          candidate.outputSchema !== undefined &&
          candidate.status !== "queued" &&
          !cancelledBeforeStart(candidate),
      )
      .toSorted((left, right) => right.ordinal - left.ordinal)[0];
    const owing = asked?.status === "completed" && asked.output === undefined ? asked : undefined;
    const forgotten =
      owing !== undefined &&
      records.runs.some((later) => later.freshContext === true && later.ordinal > owing.ordinal) &&
      contextBoundaryOrdinal(
        yield* orchestrator.getThreadRecords(threadId, ["runs", "turnItems"]),
      ) > owing.ordinal;
    return forgotten ? undefined : owing;
  });

  const hasRunOutputRequest = Effect.fn("ThreadManagementService.hasRunOutputRequest")(function* (
    threadId: ThreadId,
  ) {
    const records = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
    return (yield* runForOutput(threadId, records))?.outputSchema !== undefined;
  });

  const submitRunOutput: ThreadManagementServiceShape["submitRunOutput"] = Effect.fn(
    "ThreadManagementService.submitRunOutput",
  )(function* (input) {
    const records = yield* orchestrator.getThreadRecords(input.threadId, ["runs"]);
    // A retry of a submission already taken answers for the run it went to, which a run asked for
    // a result since may have followed. Replaying the receipt ignores the command's run and value.
    const receipt = yield* receipts
      .getByCommandId(input.commandId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const anyRun = records.runs[0];
    if (Option.isSome(receipt) && receipt.value.status === "accepted" && anyRun !== undefined) {
      const replayed = yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: input.commandId,
        threadId: input.threadId,
        runId: anyRun.id,
        value: null,
      });
      const runId = replayed.storedEvents.find(({ event }) => event.type === "run.output-submitted")
        ?.event.runId;
      if (runId !== undefined) return { runId };
    }
    const run = yield* runForOutput(input.threadId, records);
    if (run?.outputSchema === undefined) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: "This turn was not asked for a result. Reply in your message instead.",
      });
    }
    const checked = yield* checkOutput(run.outputSchema, input.json);
    if (Result.isFailure(checked)) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: checked.failure.problem,
        ...(checked.failure.cause === undefined ? {} : { cause: checked.failure.cause }),
      });
    }
    yield* dispatch({
      type: "run.output.submit",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: run.id,
      value: checked.success,
    });
    return { runId: run.id };
  });

  const waitForThread: ThreadManagementServiceShape["waitForThread"] = Effect.fn(
    "ThreadManagementService.waitForThread",
  )(function* (input) {
    const loadError = (cause: unknown) =>
      new ThreadManagementProjectionLoadError({
        projectId: input.projectId,
        threadId: input.threadId,
        cause,
      });
    // Taken before the first read, so a run update between that read and
    // the subscription below still replays.
    const afterSequence = yield* orchestrator
      .getThreadEventSequence(input.threadId)
      .pipe(Effect.mapError(loadError));
    const target = yield* getProjectThreadRecords(input, ["runs"]);
    const selectedRun =
      input.runId === undefined
        ? latestRun(target)
        : target.runs.find((candidate) => candidate.id === input.runId);
    if (input.runId !== undefined && selectedRun === undefined) {
      return yield* new ThreadManagementRunNotFoundError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (selectedRun === undefined) {
      return { threadId: input.threadId, run: null, timedOut: false };
    }
    // A restart cuts a run and continues it as a new run. Follow that chain,
    // so a cut run is not the answer while its continuation is pending.
    // Runs per matching event and is already covered by the waitForThread span.
    const outcome = Effect.fnUntraced(function* (runs: ReadonlyArray<OrchestrationV2Run>) {
      const current = runs.find((candidate) => candidate.id === selectedRun.id);
      if (current === undefined) {
        return yield* new ThreadManagementRunNotFoundError({
          threadId: input.threadId,
          runId: selectedRun.id,
        });
      }
      const run = latestRestartContinuation(runs, current);
      const pending =
        isTerminalRunStatus(run.status) && (yield* orchestrator.restartContinuationPending(run));
      const owesOutput =
        input.untilOutput === true &&
        !isBuiltinMcpDisabledByEnv() &&
        run.status === "completed" &&
        run.outputSchema !== undefined &&
        run.output === undefined;
      return { run, pending, settled: isTerminalRunStatus(run.status) && !pending && !owesOutput };
    });
    const untilDelegatedWorkSettled = input.untilDelegatedWorkSettled === true;
    const delegatedWorkResult = Effect.gen(function* () {
      const records = yield* getProjectThreadRecords(
        input,
        ["runs", "messages", "subagents", "providerThreads"],
        { messageRoles: ["user"], monitorNotificationsOnly: true },
      );
      const progress = delegatedTaskProgress(records);
      // A thread rolled back past all its work, with nothing left running, has no answer to wait for.
      if (
        progress.resultRun === undefined &&
        records.runs.every((run) => isTerminalRunStatus(run.status))
      ) {
        return latestRun(records);
      }
      if (progress.state !== "result_available") return undefined;
      const pending = yield* orchestrator
        .delegatedTaskResultPending(input.threadId)
        .pipe(Effect.mapError(loadError));
      return pending ? undefined : progress.resultRun;
    });
    const evaluate = Effect.fn("orchestrationV2.threadManagement.evaluate")(function* (
      runs: ReadonlyArray<OrchestrationV2Run>,
    ) {
      const current = yield* outcome(runs);
      if (!current.settled || !untilDelegatedWorkSettled) {
        return { ...current, resultRun: undefined };
      }
      const resultRun = yield* delegatedWorkResult;
      return { ...current, settled: resultRun !== undefined, resultRun };
    });
    const settledResult = (current: Effect.Success<ReturnType<typeof evaluate>>) => ({
      threadId: input.threadId,
      run: current.run,
      timedOut: !current.settled,
      ...(current.resultRun === undefined ? {} : { resultRun: current.resultRun }),
    });
    const initial = yield* evaluate(target.runs);
    if (initial.settled) return settledResult(initial);

    // A declined continuation records no event, so its effect settling wakes
    // the wait too.
    const wait = Stream.merge(
      Stream.mergeAll(
        (
          [
            "run.updated",
            "thread.deleted",
            ...(input.untilOutput === true ? (["run.output-submitted"] as const) : []),
            // What delegated work reads besides runs: tasks and their
            // deliveries, and a provider thread's background tasks.
            ...(untilDelegatedWorkSettled
              ? (["subagent.updated", "provider-thread.updated"] as const)
              : []),
          ] as const
        ).map((eventType) =>
          orchestrator.streamStoredEventsFrom({
            threadId: input.threadId,
            afterSequence,
            eventType,
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(loadError),
        Stream.filter(
          (stored) =>
            untilDelegatedWorkSettled ||
            stored.event.type !== "run.updated" ||
            stored.event.payload.id === selectedRun.id ||
            stored.event.payload.restartContinuationOfRunId !== undefined,
        ),
      ),
      initial.pending
        ? Stream.fromEffect(orchestrator.awaitRestartContinuation(initial.run))
        : Stream.empty,
    ).pipe(
      Stream.mapEffect(() =>
        getProjectThreadRecords(input, ["runs"]).pipe(
          Effect.flatMap((current) => evaluate(current.runs)),
        ),
      ),
      Stream.filter((current) => current.settled),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(Math.max(1, input.timeoutMs))),
    );
    const waited = Option.flatten(yield* wait);
    if (Option.isSome(waited)) return settledResult(waited.value);
    // The run may have reached a terminal status while the timeout was
    // winning the race; the final projection read decides what actually
    // happened, so only a still-active run counts as timed out.
    return settledResult(yield* evaluate((yield* getProjectThreadRecords(input, ["runs"])).runs));
  });

  const settleAfterRun: ThreadManagementServiceShape["settleAfterRun"] = Effect.fn(
    "orchestrationV2.threadManagement.settleAfterRun",
  )(function* (input) {
    const requestedAt = yield* DateTime.now;
    const { run } = yield* waitForThread({ ...input, timeoutMs: SETTLE_AFTER_RUN_WAIT_MS });
    if (run?.status !== "completed") return;
    // A message steered into this run and read after the request supersedes it.
    const { turnItems } = yield* getProjectThreadRecords(input, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["user_message"],
    });
    if (
      turnItems.some(
        (item) =>
          item.type === "user_message" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
          item.completedAt !== null &&
          !DateTime.isLessThan(DateTime.makeUnsafe(item.completedAt), requestedAt),
      )
    )
      return;
    const afterSequence = yield* orchestrator.getThreadEventSequence(input.threadId);
    const trySettle = Effect.gen(function* () {
      const sequence = yield* orchestrator.getThreadEventSequence(input.threadId);
      const records = yield* getProjectThreadRecords(input, ["runs"]);
      // Settling ends every watch; one the agent started after asking to settle must outlive it.
      if (
        threadPullRequestsOf(records.thread).some(
          (link) =>
            link.watch !== undefined &&
            !DateTime.isLessThan(DateTime.makeUnsafe(link.watch.startedAt), requestedAt),
        )
      )
        return true;
      const later = records.runs.filter((candidate) => candidate.ordinal > run.ordinal);
      const cancelledMessageIds = later
        .filter((candidate) => candidate.status === "cancelled")
        .map((candidate) => candidate.userMessageId);
      // Send now cancels a queued run and moves its message into the running turn.
      const steeredMessageIds =
        cancelledMessageIds.length === 0
          ? new Set()
          : new Set(
              (yield* getProjectThreadRecords(input, ["messages"], {
                messageIds: cancelledMessageIds,
              })).messages
                .filter((message) => message.runId === run.id)
                .map((message) => message.id),
            );
      const following = later.filter(
        (candidate) =>
          candidate.status !== "cancelled" || !steeredMessageIds.has(candidate.userMessageId),
      );
      if (following.length > 0) {
        const { messages } = yield* getProjectThreadRecords(input, ["messages"], {
          messageRunIds: following.map((candidate) => candidate.id),
          messageRoles: ["user"],
        });
        const automaticMessageIds = new Set(
          messages
            .filter(
              (message) =>
                message.role === "user" &&
                (message.notification !== undefined || message.delegatedCompletion !== undefined),
            )
            .map((message) => message.id),
        );
        if (
          messages.some((message) => !automaticMessageIds.has(message.id)) ||
          following.some((candidate) => !automaticMessageIds.has(candidate.userMessageId))
        ) {
          return true;
        }
        if (
          following.some(
            (candidate) => candidate.status !== "queued" && !isTerminalRunStatus(candidate.status),
          )
        )
          return false;
        // A wake cancelled before it started (its result was already read in-turn) did nothing.
        if (
          following.some(
            (candidate) =>
              candidate.status !== "queued" &&
              candidate.status !== "completed" &&
              !cancelledBeforeStart(candidate),
          )
        )
          return true;
      }
      const latest = latestRun(records);
      if (latest === undefined) return true;
      return yield* dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`server:settle-after-run:${input.runId}:${sequence}`),
        threadId: input.threadId,
        expectedLatestRunId: latest.id,
      }).pipe(
        Effect.as(true),
        // A notification can start between the projection read and the guarded dispatch.
        Effect.catchTags({
          OrchestratorDispatchError: () => Effect.succeed(false),
          OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed(false),
        }),
      );
    });
    yield* Stream.fromEffect(trySettle).pipe(
      Stream.concat(
        orchestrator
          .streamStoredEventsFrom({
            threadId: input.threadId,
            afterSequence,
            eventType: "run.updated",
          })
          .pipe(Stream.mapEffect(() => trySettle)),
      ),
      Stream.filter((done) => done),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(SETTLE_AFTER_RUN_WAIT_MS)),
    );
  });

  const settleThread: ThreadManagementServiceShape["settleThread"] = Effect.fn(
    "orchestrationV2.threadManagement.settleThread",
  )(function* (input) {
    const shell = input.byOwnAgent ? yield* orchestrator.getThreadShell(input.threadId) : null;
    if (shell != null && shell.activeRunId !== null) {
      yield* settleAfterRun({
        projectId: shell.projectId,
        threadId: shell.id,
        runId: shell.activeRunId,
      }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(layerScope));
      return { settlesWhenTurnEnds: true } as const;
    }
    const result = yield* dispatch({
      type: "thread.settle",
      commandId: input.commandId,
      threadId: input.threadId,
    });
    return { sequence: result.sequence };
  });

  const interruptThread: ThreadManagementServiceShape["interruptThread"] = Effect.fn(
    "ThreadManagementService.interruptThread",
  )(function* (input) {
    yield* flushUnpersistedIdleOutcomes(input.commandId, {
      includeExhausted: !hasUnpersistedIdleOutcomeCapacity(input.commandId),
    });
    const persistSeqBefore = receiptPersistSuccessSeq;
    const result = yield* withCommandIdLock(
      input.commandId,
      Effect.gen(function* () {
        const target = yield* getProjectThreadRecords(input, ["runs", "providerTurns"]);
        const explicitRun =
          input.runId === undefined
            ? undefined
            : target.runs.find((candidate) => candidate.id === input.runId);
        const priorIdle = yield* readIdleReceipt(input.commandId, input.threadId);
        const unpersisted = unpersistedIdleOutcomes.get(input.commandId);
        const cachedOutcomeBefore = persistedIdleOutcomes.get(input.commandId);
        if (hasConflictingIdleRunTarget(input.runId, priorIdle, unpersisted, cachedOutcomeBefore)) {
          return yield* new Orchestrator.OrchestratorDispatchError({
            commandId: input.commandId,
            commandType: "run.interrupt",
            cause: "Conflicting command receipt already exists.",
          });
        }
        if (unpersisted !== undefined) {
          const recoveryExpectedRunId =
            input.runId === undefined
              ? undefined
              : explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)
                ? explicitRun.id
                : null;
          yield* finalizeIdleInterruptOnce({
            projectId: input.projectId,
            commandId: input.commandId,
            threadId: input.threadId,
            expectedRunId: recoveryExpectedRunId,
            requestedRunId: input.runId,
          });
          if (explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)) {
            return {
              type: "already_terminal",
              run: explicitRun as OrchestrationV2Run & {
                readonly status: ThreadManagementTerminalRunStatus;
              },
            } as const;
          }
          return { type: "no_active_run" } as const;
        }
        if (Option.isSome(priorIdle) && priorIdle.value.commandType === "queued-run.cancel") {
          if (priorIdle.value.status === "rejected") {
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "run.interrupt",
              cause: priorIdle.value.error ?? "Command rejected",
            });
          }
          if (explicitRun?.status === "queued") {
            const dispatch = yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: input.commandId,
              threadId: input.threadId,
              runId: explicitRun.id,
            });
            return { type: "interrupt_requested", run: explicitRun, dispatch } as const;
          }
          if (explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)) {
            return {
              type: "already_terminal",
              run: explicitRun as OrchestrationV2Run & {
                readonly status: ThreadManagementTerminalRunStatus;
              },
            } as const;
          }
          return yield* new Orchestrator.OrchestratorDispatchError({
            commandId: input.commandId,
            commandType: "run.interrupt",
            cause: "Command ID was already used for queued-run.cancel.",
          });
        }
        if (Option.isSome(priorIdle) && priorIdle.value.commandType !== "run.interrupt") {
          return yield* new Orchestrator.OrchestratorDispatchError({
            commandId: input.commandId,
            commandType: "run.interrupt",
            cause: `Command ID was already used for ${priorIdle.value.commandType}.`,
          });
        }
        if (Option.isSome(priorIdle) && priorIdle.value.commandType === "run.interrupt") {
          if (CommandReceiptStore.isIdlePendingRemoteStopError(priorIdle.value.error)) {
            const rawIdleTarget = CommandReceiptStore.parseIdlePendingRemoteStopTarget(
              priorIdle.value.error,
            );
            const reservedIdleRunId = rawIdleTarget !== null ? RunId.make(rawIdleTarget) : null;
            if (
              input.runId !== undefined &&
              reservedIdleRunId !== null &&
              input.runId !== reservedIdleRunId
            ) {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: input.commandId,
                commandType: "run.interrupt",
                cause: "Conflicting command receipt already exists.",
              });
            }
            const recoveryExpectedRunId =
              input.runId === undefined
                ? undefined
                : explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)
                  ? explicitRun.id
                  : null;
            yield* finalizeIdleInterruptOnce({
              projectId: input.projectId,
              commandId: input.commandId,
              threadId: input.threadId,
              expectedRunId: recoveryExpectedRunId,
              requestedRunId: input.runId,
            });
            if (explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)) {
              return {
                type: "already_terminal",
                run: explicitRun as OrchestrationV2Run & {
                  readonly status: ThreadManagementTerminalRunStatus;
                },
              } as const;
            }
            return { type: "no_active_run" } as const;
          }
          if (CommandReceiptStore.isOrchestratorPendingRemoteStopError(priorIdle.value.error)) {
            const rawOrchTarget = CommandReceiptStore.parseOrchestratorPendingRemoteStopTarget(
              priorIdle.value.error,
            );
            const reservedOrchRunId = rawOrchTarget !== null ? RunId.make(rawOrchTarget) : null;
            if (
              input.runId !== undefined &&
              reservedOrchRunId !== null &&
              input.runId !== reservedOrchRunId
            ) {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: input.commandId,
                commandType: "run.interrupt",
                cause: "Conflicting command receipt already exists.",
              });
            }
            const activeNow = latestActiveRun(target);
            if (
              reservedOrchRunId !== null &&
              activeNow !== undefined &&
              activeNow.id === reservedOrchRunId
            ) {
              const dispatch = yield* orchestrator.dispatch({
                type: "run.interrupt",
                commandId: input.commandId,
                threadId: input.threadId,
                runId: activeNow.id,
                ...(input.reason === undefined ? {} : { reason: input.reason }),
              });
              return { type: "interrupt_requested", run: activeNow, dispatch } as const;
            }
            const detail = "Remote runner did not confirm that running jobs stopped.";
            const preservedTargetRunId =
              cachedOutcomeBefore?.targetRunId ?? reservedOrchRunId ?? input.runId;
            yield* receipts
              .upsert({
                ...priorIdle.value,
                status: "rejected",
                error: CommandReceiptStore.encodeIdleFinalizedTarget(
                  preservedTargetRunId ?? null,
                  detail,
                ),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: input.commandId,
                      commandType: "run.interrupt",
                      cause,
                    }),
                ),
              );
            noteReceiptPersistSuccess();
            recordPersistedIdleOutcome(input.commandId, {
              threadId: input.threadId,
              status: "rejected",
              error: detail,
              ...(preservedTargetRunId !== undefined ? { targetRunId: preservedTargetRunId } : {}),
            });
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "run.interrupt",
              cause: detail,
            });
          }
          if (priorIdle.value.status === "rejected") {
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "run.interrupt",
              cause:
                CommandReceiptStore.normalizePendingStopReceiptError(priorIdle.value.error) ??
                "Command rejected",
            });
          }
          if (
            priorIdle.value.status === "accepted" &&
            Number(priorIdle.value.resultSequence) === 0
          ) {
            const finalized = CommandReceiptStore.parseIdleFinalizedTarget(priorIdle.value.error);
            const preservedTargetRunId =
              cachedOutcomeBefore?.targetRunId ??
              (finalized.hasTarget ? finalized.targetRunId : input.runId);
            recordPersistedIdleOutcome(input.commandId, {
              threadId: input.threadId,
              status: "accepted",
              error: null,
              ...(preservedTargetRunId !== undefined ? { targetRunId: preservedTargetRunId } : {}),
            });
            if (explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)) {
              return {
                type: "already_terminal",
                run: explicitRun as OrchestrationV2Run & {
                  readonly status: ThreadManagementTerminalRunStatus;
                },
              } as const;
            }
            return { type: "no_active_run" } as const;
          }
          if (
            priorIdle.value.status === "accepted" &&
            Number(priorIdle.value.resultSequence) > 0 &&
            Object.prototype.hasOwnProperty.call(
              orchestrator,
              "settleCommittedRemoteWorkspaceStop",
            ) &&
            orchestrator.settleCommittedRemoteWorkspaceStop !== undefined
          ) {
            yield* orchestrator.settleCommittedRemoteWorkspaceStop({
              commandId: input.commandId,
              threadId: input.threadId,
              ...(input.runId === undefined ? {} : { explicitTargetRunId: input.runId }),
            });
          }
          if (explicitRun?.status === "queued") {
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "run.interrupt",
              cause: "Command ID was already used for run.interrupt.",
            });
          }
        }
        const cachedOutcome = persistedIdleOutcomes.get(input.commandId);
        if (cachedOutcome !== undefined) {
          yield* persistIdleInterruptReceipt(input.commandId, input.threadId, {
            status: cachedOutcome.status,
            error: cachedOutcome.error,
            ...(cachedOutcome.targetRunId !== undefined
              ? { targetRunId: cachedOutcome.targetRunId }
              : {}),
          });
          if (cachedOutcome.status === "rejected") {
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "run.interrupt",
              cause: cachedOutcome.error ?? "Command rejected",
            });
          }
          if (explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)) {
            return {
              type: "already_terminal",
              run: explicitRun as OrchestrationV2Run & {
                readonly status: ThreadManagementTerminalRunStatus;
              },
            } as const;
          }
          return { type: "no_active_run" } as const;
        }
        if (input.runId !== undefined && explicitRun === undefined) {
          return yield* new ThreadManagementRunNotFoundError({
            threadId: input.threadId,
            runId: input.runId,
          });
        }
        const latestStartedRun = latestStartedOrExecutedRun(target.runs);
        if (explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)) {
          yield* finalizeIdleInterruptOnce({
            projectId: input.projectId,
            commandId: input.commandId,
            threadId: input.threadId,
            requestedRunId: input.runId,
            expectedRunId:
              latestActiveRun(target) === undefined && explicitRun.id === latestStartedRun?.id
                ? explicitRun.id
                : null,
          });
          return {
            type: "already_terminal",
            run: explicitRun as OrchestrationV2Run & {
              readonly status: ThreadManagementTerminalRunStatus;
            },
          } as const;
        }
        if (explicitRun?.status === "queued") {
          const dispatch = yield* orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: input.commandId,
            threadId: input.threadId,
            runId: explicitRun.id,
          });
          return { type: "interrupt_requested", run: explicitRun, dispatch } as const;
        }
        const interruptibleRun = latestActiveRun(target);
        if (interruptibleRun === undefined) {
          if (input.runId === undefined) {
            yield* finalizeIdleInterruptOnce({
              projectId: input.projectId,
              commandId: input.commandId,
              threadId: input.threadId,
              expectedRunId: undefined,
              requestedRunId: input.runId,
            });
            return { type: "no_active_run" } as const;
          }
          return yield* new ThreadManagementThreadNotInterruptibleError({
            threadId: input.threadId,
            runId: input.runId,
          });
        }
        if (input.runId !== undefined && interruptibleRun.id !== input.runId) {
          return yield* new ThreadManagementThreadNotInterruptibleError({
            threadId: input.threadId,
            runId: input.runId,
          });
        }
        const dispatch = yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: input.commandId,
          threadId: input.threadId,
          runId: interruptibleRun.id,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        });
        return { type: "interrupt_requested", run: interruptibleRun, dispatch } as const;
      }),
    );
    if (
      receiptPersistSuccessSeq > persistSeqBefore &&
      [...unpersistedIdleOutcomes.values()].some(
        (entry) =>
          entry.nextRecoveryPersistSeq !== null &&
          receiptPersistSuccessSeq >= entry.nextRecoveryPersistSeq,
      )
    ) {
      yield* flushUnpersistedIdleOutcomes(input.commandId);
    }
    return result;
  });

  const forceStopThread: ThreadManagementServiceShape["forceStopThread"] = Effect.fn(
    "ThreadManagementService.forceStopThread",
  )(
    function* (input) {
      // Under the thread lock no new run can be created between the check and the kill. The
      // settlement below dispatches, which takes that lock itself, so it runs after release.
      const { records, target, killed, remoteStopPromise } = yield* threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const records = yield* orchestrator.getThreadRecords(input.threadId, [
            "runs",
            "providerThreads",
            "providerTurns",
          ]);
          // The run Force stop acts on: the active one, else the latest that started. Queued
          // follow-ups never ran, so they neither count as targets nor supersede the request.
          const target = latestActiveRun(records) ?? latestStartedOrExecutedRun(records.runs);
          if (input.runId !== undefined && input.runId !== target?.id) {
            return yield* new OrchestrationV2ForceStopThreadError({
              threadId: input.threadId,
              reason: "superseded",
            });
          }
          // Fence and start stopping remote jobs BEFORE killing agentScope triggers lease release.
          const remoteStopPromise =
            sessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes
              ? sessions.remoteRoutes.prepareStop(input.threadId)
              : undefined;
          // Shared scopes are never tracked per thread, so this only kills the thread's own agent.
          const killed = yield* agentScope.kill(input.threadId);
          return { records, target, killed, remoteStopPromise };
        }),
      );
      const remoteRoutes =
        sessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes
          ? sessions.remoteRoutes
          : undefined;
      const remoteStop =
        remoteStopPromise !== undefined
          ? yield* RemoteBinding.awaitRemoteStopEffect(remoteStopPromise)
          : undefined;
      const priorRemoteStop = records.thread.remoteStopStatus;
      const priorRemoteStopBelongsToTarget =
        priorRemoteStop !== undefined &&
        priorRemoteStop !== null &&
        (priorRemoteStop.state === "remote_state_unknown" ||
          priorRemoteStop.state === "stop_accepted") &&
        (priorRemoteStop.runId == null || target == null || priorRemoteStop.runId === target.id);
      const remoteStopConfirmedInProcess =
        (remoteStop !== undefined && remoteStop.confirmed && remoteStop.attempted) ||
        remoteRoutes?.hasConfirmedStop(
          input.threadId,
          target === undefined
            ? undefined
            : (ownerRunId) => ownerRunId === undefined || ownerRunId === target.id,
        ) === true;
      const unrecoverableRemoteStop =
        priorRemoteStopBelongsToTarget && !remoteStopConfirmedInProcess;
      const remoteStopUnconfirmed =
        (remoteStop !== undefined && !remoteStop.confirmed) || unrecoverableRemoteStop;
      if (remoteStopUnconfirmed) {
        yield* Effect.logWarning("Remote job stop unconfirmed during force stop", {
          threadId: input.threadId,
          detail:
            (remoteStop !== undefined && !remoteStop.confirmed ? remoteStop.detail : undefined) ??
            (priorRemoteStopBelongsToTarget ? priorRemoteStop?.detail : undefined),
        });
      }
      const stopReason = remoteStopUnconfirmed
        ? "Force stopped locally; remote job stop unconfirmed."
        : FORCE_STOP_REASON;
      const sessionIds = new Set(
        records.providerThreads.flatMap((providerThread) =>
          providerThread.appThreadId === input.threadId && providerThread.providerSessionId !== null
            ? [providerThread.providerSessionId]
            : [],
        ),
      );
      // A run that already ended may still hold background work; settling it is a no-op otherwise.
      const run = target;
      if (run !== undefined) {
        const active = isActiveRun(run);
        const providerTurn = records.providerTurns.findLast(
          (turn) =>
            turn.runAttemptId === run.activeAttemptId && (!active || turn.status === "running"),
        );
        const commandId = CommandId.make(
          `server:force-stop:${run.id}:${yield* Clock.currentTimeMillis}`,
        );
        yield* providerTurn === undefined && !active
          ? Effect.void
          : providerTurn === undefined
            ? orchestrator.dispatch({
                type: "run.interrupt",
                commandId,
                threadId: input.threadId,
                runId: run.id,
                reason: stopReason,
              })
            : orchestrator.dispatch({
                type: "thread.background-work.settle",
                commandId,
                threadId: input.threadId,
                providerThreadId: providerTurn.providerThreadId,
                providerTurnId: providerTurn.id,
                reason: stopReason,
              });
      }
      const ownProviderThreadIds = records.providerThreads.flatMap((providerThread) =>
        providerThread.appThreadId === input.threadId ? [providerThread.id] : [],
      );
      // Settling the target can promote a queued follow-up onto the same session; that run is
      // not Force stop's to end. Only a newer run bound to a provider thread on this session
      // counts. An unreadable thread counts as one, so its sessions are kept.
      const throughRunOrdinal = target?.ordinal ?? 0;
      const laterRunActive = (providerSessionId: ProviderSessionId) =>
        orchestrator.getThreadRecords(input.threadId, ["runs", "providerThreads"]).pipe(
          Effect.map(({ runs, providerThreads }) => {
            const onSession = new Set(
              providerThreads.flatMap((providerThread) =>
                providerThread.providerSessionId === providerSessionId ? [providerThread.id] : [],
              ),
            );
            return runs.some(
              (run) =>
                run.ordinal > throughRunOrdinal &&
                isActiveRun(run) &&
                run.providerThreadId !== null &&
                onSession.has(run.providerThreadId),
            );
          }),
          Effect.orElseSucceed(() => true),
        );
      const detach = (providerSessionId: ProviderSessionId) =>
        sessions
          .detach({ providerSessionId, threadId: input.threadId, detail: FORCE_STOP_REASON })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.force-stop-detach-failed", {
                threadId: input.threadId,
                cause,
              }),
            ),
            Effect.forkIn(layerScope),
          );
      let shared = false;
      const sharedWith = new Set<ThreadId>();
      const releases: Array<{
        readonly providerSessionId: ProviderSessionId;
        readonly fiber: Fiber.Fiber<boolean, ProviderSessionManager.ProviderSessionManagerV2Error>;
      }> = [];
      for (const providerSessionId of sessionIds) {
        if (!(yield* sessions.isLive(providerSessionId))) continue;
        // Decided just before teardown, so the reply matches what happens to the process.
        const others = yield* sessions.otherWorkingThreads({
          providerSessionId,
          threadId: input.threadId,
        });
        for (const threadId of others) sharedWith.add(threadId);
        if (others.length > 0) {
          shared = true;
          yield* detach(providerSessionId);
          continue;
        }
        // The session manager re-checks atomically with turn starts and keeps a session a
        // sibling began using in the meantime.
        const fiber = yield* sessions
          .releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds,
            throughRunOrdinal,
            // A promoted follow-up may not have marked its turn busy yet.
            keepIf: laterRunActive(providerSessionId),
            reason: "manual_shutdown",
            detail: FORCE_STOP_REASON,
          })
          .pipe(Effect.forkIn(layerScope));
        releases.push({ providerSessionId, fiber });
      }
      // Teardown waits on the provider's own exit paths; past this bound it keeps going on its own.
      let releasing = false;
      for (const release of releases) {
        const released = yield* Fiber.join(release.fiber).pipe(
          Effect.timeoutOption(FORCE_STOP_RELEASE_WAIT),
        );
        if (Option.isNone(released)) {
          releasing = true;
        } else if (!released.value && !(yield* laterRunActive(release.providerSessionId))) {
          shared = true;
          yield* detach(release.providerSessionId);
        }
      }
      const stillRemoteUnconfirmed =
        unrecoverableRemoteStop ||
        (remoteStopUnconfirmed &&
          (remoteRoutes === undefined || remoteRoutes.hasUnconfirmedStop(input.threadId)));
      const shouldReportRemoteStop =
        stillRemoteUnconfirmed ||
        (remoteStop !== undefined &&
          (remoteStop.attempted || remoteStopUnconfirmed || priorRemoteStopBelongsToTarget));
      let remoteStopStatus: OrchestrationV2RemoteStopStatus | undefined;
      if (shouldReportRemoteStop) {
        const expectedRunId =
          (priorRemoteStopBelongsToTarget ? priorRemoteStop?.runId : undefined) ??
          target?.id ??
          null;
        remoteStopStatus = yield* threadDispatch.withLock(
          input.threadId,
          Effect.gen(function* () {
            const current = yield* orchestrator.getThreadRecords(input.threadId, ["runs"]);
            const currentRemoteStop = current.thread.remoteStopStatus ?? null;
            const currentRemoteStopRun =
              currentRemoteStop?.runId != null
                ? current.runs.find((run) => run.id === currentRemoteStop.runId)
                : undefined;
            const hasNewerRun = current.runs.some(
              (run) =>
                run.ordinal > throughRunOrdinal &&
                (run.startedAt !== null || (run.status !== "queued" && run.status !== "cancelled")),
            );
            const currentBelongsToNewerRun =
              currentRemoteStop !== null &&
              ((currentRemoteStopRun !== undefined &&
                currentRemoteStopRun.ordinal > throughRunOrdinal) ||
                (currentRemoteStop.runId != null &&
                  currentRemoteStop.runId !== expectedRunId &&
                  currentRemoteStopRun === undefined));
            const currentUnresolvedForOtherRun =
              currentRemoteStop !== null &&
              currentRemoteStop.runId != null &&
              currentRemoteStop.runId !== expectedRunId &&
              currentRemoteStop.state !== "remote_terminal_confirmed";
            const currentChangedSinceSnapshot =
              currentRemoteStop !== null &&
              (priorRemoteStop == null ||
                currentRemoteStop.updatedAt !== priorRemoteStop.updatedAt ||
                currentRemoteStop.state !== priorRemoteStop.state ||
                currentRemoteStop.needsAttention !== priorRemoteStop.needsAttention ||
                currentRemoteStop.runId !== priorRemoteStop.runId);
            const supersededByNewerStop =
              currentBelongsToNewerRun ||
              (currentRemoteStop !== null &&
                currentRemoteStop.runId == null &&
                currentChangedSinceSnapshot) ||
              (stillRemoteUnconfirmed &&
                currentRemoteStop !== null &&
                currentRemoteStop.state === "remote_terminal_confirmed" &&
                currentRemoteStop.runId === expectedRunId &&
                currentChangedSinceSnapshot) ||
              (!stillRemoteUnconfirmed &&
                (currentUnresolvedForOtherRun ||
                  (hasNewerRun &&
                    !(
                      expectedRunId !== null &&
                      currentRemoteStop?.runId === expectedRunId &&
                      currentRemoteStop.state !== "remote_terminal_confirmed"
                    ))));

            const now = yield* DateTime.now;
            const writerLockHolderThreadId =
              remoteRoutes?.getWriterLockHolder(input.threadId) ??
              (stillRemoteUnconfirmed && priorRemoteStopBelongsToTarget
                ? (priorRemoteStop?.writerLockHolderThreadId ?? null)
                : null);
            const status: OrchestrationV2RemoteStopStatus = stillRemoteUnconfirmed
              ? {
                  state: "remote_state_unknown",
                  needsAttention: true,
                  runId: expectedRunId,
                  writerLockHolderThreadId,
                  detail:
                    (remoteStop !== undefined && !remoteStop.confirmed
                      ? remoteStop.detail
                      : undefined) ??
                    (priorRemoteStopBelongsToTarget ? priorRemoteStop?.detail : undefined) ??
                    "Remote stop confirmation could not be recovered because the remote route is no longer active.",
                  updatedAt: DateTime.formatIso(now),
                }
              : {
                  state: "remote_terminal_confirmed",
                  needsAttention: false,
                  runId: expectedRunId,
                  writerLockHolderThreadId: supersededByNewerStop ? null : writerLockHolderThreadId,
                  detail: null,
                  updatedAt: DateTime.formatIso(now),
                };

            if (
              !supersededByNewerStop &&
              Object.prototype.hasOwnProperty.call(orchestrator, "recordRemoteStopStatus") &&
              orchestrator.recordRemoteStopStatus !== undefined
            ) {
              yield* orchestrator.recordRemoteStopStatus({
                threadId: input.threadId,
                runId: status.runId ?? target?.id,
                status,
              });
            }
            return status;
          }),
        );
      }
      return {
        outcome: stillRemoteUnconfirmed
          ? "remote_state_unknown"
          : killed
            ? "killed"
            : shared
              ? "shared"
              : releasing
                ? "releasing"
                : "released",
        sharedWithThreadIds: [...sharedWith],
        ...(remoteStopStatus === undefined ? {} : { remoteStop: remoteStopStatus }),
      } as const;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isForceStopThreadError(cause)
            ? cause
            : new OrchestrationV2ForceStopThreadError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  const stopWorkflow: ThreadManagementServiceShape["stopWorkflow"] = Effect.fn(
    "ThreadManagementService.stopWorkflow",
  )(
    function* (input) {
      const records = yield* orchestrator
        .getThreadRecords(input.threadId, ["subagents", "runs", "providerThreads"])
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable", cause }),
          ),
        );
      if (records.thread.deletedAt !== null) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      // Check mode limits under the lock so users cannot raise modes between validation and Stop.
      const limit = yield* DispatchModeLimit;
      const exceeded =
        limit === undefined ? undefined : exceededDispatchModeLimit(limit, records.thread);
      if (limit !== undefined && exceeded !== undefined) {
        if (limit.refused !== undefined) {
          yield* Ref.set(limit.refused, {
            threadId: input.threadId,
            runtimeMode: records.thread.runtimeMode,
            interactionMode: records.thread.interactionMode,
            mode: exceeded,
          });
        }
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      const task = records.subagents.find((candidate) => candidate.id === input.subagentId);
      if (
        task === undefined ||
        task.threadId !== input.threadId ||
        task.workflow === undefined ||
        task.status !== "running"
      ) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "not-running" });
      }
      if (task.origin !== "provider_native" || task.driver !== "claudeAgent") {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unsupported" });
      }
      const providerThreadId =
        task.providerThreadId ??
        records.runs.find((run) => run.id === task.runId)?.providerThreadId;
      const providerThread = records.providerThreads.find(
        (candidate) =>
          candidate.id === providerThreadId &&
          candidate.appThreadId === input.threadId &&
          candidate.providerInstanceId === task.providerInstanceId &&
          candidate.driver === task.driver,
      );
      const taskId = task.nativeTaskRef?.nativeId;
      if (providerThread?.providerSessionId == null || taskId == null || taskId.length === 0) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      const runtime = yield* sessions
        .get(providerThread.providerSessionId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable", cause }),
          ),
        );
      if (Option.isNone(runtime)) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unavailable" });
      }
      if (runtime.value.stopTask === undefined) {
        return yield* new OrchestrationV2StopWorkflowError({ ...input, reason: "unsupported" });
      }
      // Bounded so a provider that never answers cannot hold the thread lock.
      yield* runtime.value.stopTask({ providerThread, taskId }).pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (cause) =>
            new OrchestrationV2StopWorkflowError({
              ...input,
              reason: "stop-failed",
              cause,
            }),
        ),
      );
    },
    (effect, input) => effect.pipe((effect) => threadDispatch.withLock(input.threadId, effect)),
  );

  const awaitBackgroundTasks: ThreadManagementServiceShape["awaitBackgroundTasks"] = Effect.fn(
    "ThreadManagementService.awaitBackgroundTasks",
  )(function* (input) {
    const unavailable = (cause?: unknown) =>
      new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unavailable",
        ...(cause === undefined ? {} : { cause }),
      });
    const records = yield* orchestrator
      .getThreadRecords(input.threadId, ["providerThreads"])
      .pipe(Effect.mapError(unavailable));
    const providerThread = records.providerThreads.find(
      (candidate) =>
        candidate.id === records.thread.activeProviderThreadId &&
        candidate.appThreadId === input.threadId,
    );
    if (records.thread.deletedAt !== null || providerThread?.providerSessionId == null) {
      return yield* unavailable();
    }
    const runtime = yield* sessions
      .get(providerThread.providerSessionId)
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(runtime)) {
      return yield* unavailable();
    }
    if (runtime.value.awaitBackgroundTasks === undefined) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unsupported",
      });
    }
    const { matched } = yield* runtime.value
      .awaitBackgroundTasks({ providerThread, taskIds: input.taskIds, awaited: input.awaited })
      .pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (cause) =>
            new ThreadManagementBackgroundWaitError({
              threadId: input.threadId,
              reason: "failed",
              cause,
            }),
        ),
      );
    if (input.awaited && matched.length === 0) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unmatched",
      });
    }
    const matchedIds = new Set(matched);
    return { matched, unmatched: input.taskIds.filter((taskId) => !matchedIds.has(taskId)) };
  });

  // Mirrors what Orchestrator's thread.stop would change; a clause missing here leaves that work running.
  const childNeedsStop = (
    child: ProjectionRecords<"runs" | "providerThreads" | "turnItems" | "subagents">,
    stopScope?: {
      readonly targetSubagentIds?: ReadonlySet<NodeId> | undefined;
      readonly stopCommittedAt?: DateTime.Utc | undefined;
    },
  ): { readonly shouldStop: boolean; readonly excludedRunIds: ReadonlySet<RunId> } => {
    if (child.thread.deletedAt !== null) {
      return { shouldStop: false, excludedRunIds: new Set() };
    }
    const isAfterStop = (timestamp: DateTime.Utc | null | undefined): boolean =>
      stopScope?.stopCommittedAt !== undefined &&
      timestamp != null &&
      DateTime.isGreaterThan(timestamp, stopScope.stopCommittedAt);
    const postCutoffSubagentIds =
      stopScope?.stopCommittedAt === undefined
        ? new Set<NodeId>()
        : new Set(
            child.subagents
              .filter((subagent) => isAfterStop(subagent.startedAt))
              .map((subagent) => subagent.id),
          );
    const preCutoffOnlyWakeMessageIds = new Set(
      child.runs.flatMap((run) => {
        const delivery = run.delegatedCompletion?.delivery;
        return delivery != null &&
          !delivery.taskIds.some((taskId) => postCutoffSubagentIds.has(taskId))
          ? [delivery.messageId]
          : [];
      }),
    );
    const excludedRunIds = new Set<RunId>();
    const eligibleRuns: Array<(typeof child.runs)[number]> = [];
    for (const run of child.runs) {
      if (
        isRunExcludedByStopScope(run, stopScope) &&
        !preCutoffOnlyWakeMessageIds.has(run.userMessageId)
      ) {
        excludedRunIds.add(run.id);
      } else {
        eligibleRuns.push(run);
      }
    }
    const eligibleTurnItems = child.turnItems.filter(
      (item) =>
        (item.runId === null || !excludedRunIds.has(item.runId)) && !isAfterStop(item.startedAt),
    );
    const eligibleSubagents = child.subagents.filter(
      (task) =>
        (task.runId === null || !excludedRunIds.has(task.runId)) && !isAfterStop(task.startedAt),
    );
    const latestRun = eligibleRuns.findLast((run) => run.status !== "queued");
    const hasStoppableRun = eligibleRuns.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "queued" ||
        run.delegatedCompletion?.delivery != null,
    );
    const hasPendingRecovery =
      latestRun !== undefined &&
      (latestRun.status === "cancelled" ||
        (latestRun.status === "failed" &&
          (latestRun.restartContinuationOfRunId !== undefined ||
            child.thread.limitRecovery?.runId !== latestRun.id ||
            child.thread.limitRecovery.autoResume !== false)));
    const hasPendingSubagent = eligibleSubagents.some(
      (task) =>
        (task.origin === "provider_native" &&
          task.runId !== null &&
          isOrchestrationV2WorkActive(task.status)) ||
        (task.origin === "app_owned" &&
          (isOrchestrationV2WorkActive(task.status) ||
            (task.runId !== null &&
              task.completionDelivery?.state !== "acknowledged" &&
              task.completionDelivery?.state !== "delivered" &&
              task.completionDelivery?.state !== "disposed"))),
    );
    const isAfterStopIso = (timestamp: string | null | undefined) =>
      stopScope?.stopCommittedAt !== undefined &&
      timestamp != null &&
      DateTime.isGreaterThan(DateTime.makeUnsafe(timestamp), stopScope.stopCommittedAt);
    const shouldStop =
      hasStoppableRun ||
      hasPendingRecovery ||
      (child.thread.limitRecovery?.autoResume === true &&
        !excludedRunIds.has(child.thread.limitRecovery.runId)) ||
      (child.thread.pullRequests ?? []).some(
        (link) => link.watch !== undefined && !isAfterStopIso(link.watch.startedAt),
      ) ||
      (child.thread.threadWatches ?? []).some((watch) => !isAfterStopIso(watch.createdAt)) ||
      derivePendingBackgroundWork({
        latestRun,
        providerThreads: child.providerThreads,
        turnItems: eligibleTurnItems,
        activeProviderThreadId: child.thread.activeProviderThreadId,
        runs: eligibleRuns,
      }).length > 0 ||
      eligibleTurnItems.some(
        (item) => item.type === "link_request" && item.linkStatus === "pending",
      ) ||
      hasPendingSubagent;
    return { shouldStop, excludedRunIds };
  };

  const stopDelegatedTasksWalk: (input: {
    readonly remoteDispatch?: Orchestrator.OrchestratorV2["Service"]["dispatch"];
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly reason?: string | undefined;
    readonly progress?: Orchestrator.DelegatedTasksStopProgress;
    readonly excludedSourceRunIds?: ReadonlySet<RunId>;
  }) => Effect.Effect<
    void,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  > = Effect.fn("ThreadManagementService.stopDelegatedTasksWalk")(function* (input) {
    const { subagents } = yield* orchestrator.getThreadRecords(input.threadId, ["subagents"]);
    const modeLimit = yield* DispatchModeLimit;
    const stopModeLimit =
      modeLimit === undefined
        ? undefined
        : {
            runtimeMode: modeLimit.runtimeMode,
            interactionMode: modeLimit.interactionMode,
          };
    const failures: Array<
      Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
    > = [];
    const stopCommittedAt =
      input.progress?.stopCommittedAt === undefined
        ? undefined
        : DateTime.makeUnsafe(input.progress.stopCommittedAt);
    const targetSubagentIds = input.progress?.targetSubagentIds;
    const targetSubagents = subagents.filter((task) => {
      if (stopCommittedAt !== undefined && task.startedAt !== null) {
        if (DateTime.isGreaterThan(task.startedAt, stopCommittedAt)) return false;
        // A pre-cutoff remote follow-up recorded after the Stop snapshot still belongs to this Stop.
        if (
          task.origin === "app_owned" &&
          task.childThreadId === null &&
          task.remoteChild !== undefined
        ) {
          return true;
        }
      }
      if (targetSubagentIds !== undefined && !targetSubagentIds.has(task.id)) return false;
      if (stopCommittedAt !== undefined && task.startedAt !== null) {
        return !DateTime.isGreaterThan(task.startedAt, stopCommittedAt);
      }
      if (
        input.excludedSourceRunIds !== undefined &&
        task.runId !== null &&
        input.excludedSourceRunIds.has(task.runId)
      ) {
        return false;
      }
      return true;
    });
    const targetSubagentIdSet = new Set(targetSubagents.map((task) => task.id));
    const postCutoffRemoteThreads = new Set(
      subagents.flatMap((task) => {
        if (
          task.origin !== "app_owned" ||
          task.childThreadId !== null ||
          task.remoteChild === undefined ||
          targetSubagentIdSet.has(task.id)
        ) {
          return [];
        }
        const isPostCutoff =
          stopCommittedAt !== undefined && task.startedAt !== null
            ? DateTime.isGreaterThan(task.startedAt, stopCommittedAt)
            : input.excludedSourceRunIds !== undefined &&
              task.runId !== null &&
              input.excludedSourceRunIds.has(task.runId);
        return isPostCutoff
          ? [`${task.remoteChild.environmentId}\0${task.remoteChild.threadId}`]
          : [];
      }),
    );
    const activeChildThreadIds = new Set(
      targetSubagents.flatMap((task) =>
        task.origin === "app_owned" &&
        task.childThreadId !== null &&
        isOrchestrationV2WorkActive(task.status)
          ? [task.childThreadId]
          : [],
      ),
    );
    const stoppedChildThreadIds = new Set<ThreadId>();
    for (const task of targetSubagents) {
      if (task.origin !== "app_owned") continue;
      if (task.childThreadId === null) {
        // A task in a linked environment ends here; its follower then stops it there.
        // One with its result keeps it, but its thread there may run follow-up work.
        if (task.remoteChild === undefined) continue;
        const remoteThreadKey = `${task.remoteChild.environmentId}\0${task.remoteChild.threadId}`;
        // Skip stopping a finished remote task if a post-cutoff follow-up now owns that remote thread.
        if (task.result !== null && postCutoffRemoteThreads.has(remoteThreadKey)) continue;
        const commandId = CommandId.make(`${input.commandId}:stop:${task.id}`);
        yield* (input.remoteDispatch ?? dispatch)(
          task.result === null
            ? {
                type: "delegated_task.remote.complete",
                commandId,
                parentThreadId: input.threadId,
                taskId: task.id,
                status: "interrupted",
                result:
                  input.reason === undefined
                    ? "Stopped with its parent."
                    : `Stopped with its parent: ${input.reason}`,
                ...(stopModeLimit === undefined ? {} : { stopModeLimit }),
                ...(stopCommittedAt === undefined ? {} : { stopCommittedAt }),
              }
            : {
                type: "delegated_task.remote.stop",
                commandId,
                parentThreadId: input.threadId,
                taskId: task.id,
                ...(stopModeLimit === undefined ? {} : { stopModeLimit }),
                ...(stopCommittedAt === undefined ? {} : { stopCommittedAt }),
              },
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Unable to stop a delegated task", {
              parentThreadId: input.threadId,
              taskId: task.id,
              error,
            }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
          ),
        );
        continue;
      }
      const threadId = task.childThreadId;
      // Follow-up tasks reuse a child thread; walk its subtree only once.
      if (stoppedChildThreadIds.has(threadId)) continue;
      stoppedChildThreadIds.add(threadId);
      if (input.progress?.settledSubtreeThreadIds.has(threadId) === true) continue;
      yield* Effect.gen(function* () {
        const alreadySettledSelf = input.progress?.excludedStopThreadIds.has(threadId) === true;
        let hasAppOwnedChildren = true;
        let excludedChildRunIds: ReadonlySet<RunId> | undefined;
        if (!alreadySettledSelf) {
          let shouldStop = activeChildThreadIds.has(threadId);
          if (!shouldStop) {
            const child = yield* orchestrator.getThreadRecords(
              threadId,
              ["runs", "providerThreads", "turnItems", "subagents"],
              {
                turnItemTypes: ["command_execution", "dynamic_tool", "subagent", "link_request"],
                turnItemStatuses: ["pending", "running", "waiting"],
              },
            );
            const inspection = childNeedsStop(child, {
              targetSubagentIds,
              stopCommittedAt,
            });
            shouldStop = inspection.shouldStop;
            excludedChildRunIds = inspection.excludedRunIds;
            hasAppOwnedChildren = child.subagents.some(
              (childTask) =>
                childTask.origin === "app_owned" &&
                (childTask.runId === null || !inspection.excludedRunIds.has(childTask.runId)) &&
                (stopCommittedAt === undefined ||
                  childTask.startedAt === null ||
                  !DateTime.isGreaterThan(childTask.startedAt, stopCommittedAt)),
            );
          }
          if (shouldStop) {
            const childStop = dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`${input.commandId}:stop:${threadId}`),
              threadId,
              stopDelegatedTasks: false,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            });
            yield* stopCommittedAt !== undefined || targetSubagentIds !== undefined
              ? Effect.provideService(childStop, DelegatedStopScope, {
                  stopCommittedAt,
                  targetSubagentIds,
                })
              : childStop;
          }
          // Record both idle-skipped and successfully-stopped children so a retry never interrupts new work.
          input.progress?.excludedStopThreadIds.add(threadId);
        }
        if (hasAppOwnedChildren) {
          yield* stopDelegatedTasksWalk({
            threadId,
            commandId: input.commandId,
            reason: input.reason,
            ...(excludedChildRunIds === undefined || excludedChildRunIds.size === 0
              ? {}
              : { excludedSourceRunIds: excludedChildRunIds }),
            // targetSubagentIds scopes only the root parent; descendants of targeted children keep stopCommittedAt.
            ...(input.progress === undefined
              ? {}
              : {
                  progress: {
                    ...(input.progress.stopCommittedAt === undefined
                      ? {}
                      : { stopCommittedAt: input.progress.stopCommittedAt }),
                    excludedStopThreadIds: input.progress.excludedStopThreadIds,
                    settledSubtreeThreadIds: input.progress.settledSubtreeThreadIds,
                  },
                }),
          });
        }
        input.progress?.settledSubtreeThreadIds.add(threadId);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Unable to stop a delegated task", {
            parentThreadId: input.threadId,
            threadId,
            error,
          }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
        ),
      );
    }
    const primaryFailure =
      failures.find((error) => error._tag !== "OrchestratorThreadAboveModeLimitError") ??
      failures[0];
    if (primaryFailure !== undefined) return yield* primaryFailure;
  });

  const stopDelegatedTasks: ThreadManagementServiceShape["stopDelegatedTasks"] = Effect.fn(
    "ThreadManagementService.stopDelegatedTasks",
  )(function* (input) {
    return yield* input.settleOutbox === true
      ? orchestrator.runInlineDelegatedTasksStop(input.commandId, (progress) =>
          stopDelegatedTasksWalk({ ...input, progress }),
        )
      : stopDelegatedTasksWalk(input);
  });

  return ThreadManagementService.of({
    ensureLegacyTranscript,
    searchThreadStream: (input) =>
      Stream.unwrap(
        ensureProjectionTranscript(input.threadId).pipe(
          Effect.as(orchestrator.searchThreadStream(input)),
        ),
      ),
    searchThread: Effect.fn("ThreadManagementService.searchThread")(function (input) {
      return ensureProjectionTranscript(input.threadId).pipe(
        Effect.andThen(orchestrator.searchThread(input)),
      );
    }),
    dispatch,
    getThreadHistoryPage: Effect.fn("ThreadManagementService.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(
            orchestrator.getThreadHistoryPage(
              threadId,
              cursor,
              throughEntryId,
              conversationOnly,
              workMode,
            ),
          ),
        );
      },
    ),
    getTimelinePage: Effect.fn("ThreadManagementService.getTimelinePage")(
      function (threadId, options) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.getTimelinePage(threadId, options)),
        );
      },
    ),
    getMessageCount: Effect.fn("ThreadManagementService.getMessageCount")(function (threadId) {
      return ensureProjectionTranscript(threadId).pipe(
        Effect.andThen(orchestrator.getMessageCount(threadId)),
      );
    }),
    getRunCount: Effect.fn("ThreadManagementService.getRunCount")(function (threadId) {
      return ensureProjectionTranscript(threadId).pipe(
        Effect.andThen(orchestrator.getRunCount(threadId)),
      );
    }),
    getMessagesById: Effect.fn("ThreadManagementService.getMessagesById")(
      function (threadId, messageIds) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.getMessagesById(threadId, messageIds)),
        );
      },
    ),
    getTurnItem: Effect.fn("ThreadManagementService.getTurnItem")(function (input) {
      return ensureProjectionTranscript(input.threadId).pipe(
        Effect.andThen(orchestrator.getTurnItem(input)),
        Effect.map((item) => ({ item: item === null ? null : projectTurnItemForDetail(item) })),
      );
    }),
    getThreadRecords: Effect.fn("ThreadManagementService.getThreadRecords")(
      function (threadId, fields, filter) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.getThreadRecords(threadId, fields, filter)),
        );
      },
    ),
    getThreadProjection,
    getCheckpointContext,
    getThreadSnapshot,
    getThreadTranscript,
    getThreadSnapshotWindow,
    getProjectThreadRecords,
    getAgentAwarenessSnapshot: orchestrator.getAgentAwarenessSnapshot,
    getShellSnapshot: orchestrator.getShellSnapshot,
    listActiveSubagentThreadIds: orchestrator.listActiveSubagentThreadIds,
    countThreads: orchestrator.countThreads,
    listActiveShellIndex: orchestrator.listActiveShellIndex,
    listOlderSettledThreads: orchestrator.listOlderSettledThreads,
    readShellSnapshot: orchestrator.readShellSnapshot,
    getThreadShell: orchestrator.getThreadShell,
    listThreadDescendantIds: orchestrator.listThreadDescendantIds,
    listAppOwnedChildThreadIds: Effect.fn("ThreadManagementService.listAppOwnedChildThreadIds")(
      function (threadId) {
        return ensureProjectionTranscript(threadId).pipe(
          Effect.andThen(orchestrator.listAppOwnedChildThreadIds(threadId)),
        );
      },
    ),
    getThreadTitles: orchestrator.getThreadTitles,
    getThreadLinkMetadata: orchestrator.getThreadLinkMetadata,
    listProjectThreads,
    sendToThread,
    hasRunOutputRequest,
    submitRunOutput,
    assertProviderInstanceEnabled,
    isProviderInstanceEnabledForProject,
    hasReceipt,
    waitForThread,
    settleAfterRun,
    settleThread,
    interruptThread,
    stopDelegatedTasks,
    stopWorkflow,
    forceStopThread,
    awaitBackgroundTasks,
    getThreadEventSequence: orchestrator.getThreadEventSequence,
    recoverDelegatedTask: orchestrator.recoverDelegatedTask,
    cancelDelegatedTask: orchestrator.cancelDelegatedTask,
    delegatedTaskResultPending: orchestrator.delegatedTaskResultPending,
    streamStoredEvents: orchestrator.streamStoredEvents,
    streamStoredEventsFrom: orchestrator.streamStoredEventsFrom,
    streamDomainEvents: orchestrator.streamDomainEvents,
  });
});

const layerThreadWorktreeRestoreNoop = Layer.succeed(ThreadWorktreeRestore, {
  restore: Effect.fn("ThreadWorktreeRestore.restore")(function () {
    return Effect.void;
  }),
  takeRecreated: Effect.fn("ThreadWorktreeRestore.takeRecreated")(function () {
    return Effect.undefined;
  }),
});

const layerLegacyV1ThreadImporterNoop = Layer.succeed(
  LegacyV1ThreadImporter.LegacyV1ThreadImporter,
  LegacyV1ThreadImporter.LegacyV1ThreadImporter.of({
    pendingThreadCount: Effect.succeed(0),
    reconcileShells: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
    ensureTranscript: Effect.fn("LegacyV1ThreadImporter.ensureTranscript")(function () {
      return Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 });
    }),
    importPendingTranscripts: Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
  }),
);

export const layerWithOptions = (options?: {
  readonly maxUnpersistedIdleOutcomes?: number;
  readonly maxUnpersistedIdleOutcomeRetries?: number;
  readonly maxUnpersistedIdleOutcomeFlushBatch?: number;
}): Layer.Layer<
  ThreadManagementService,
  never,
  | Orchestrator.OrchestratorV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerSettings.ServerSettingsService
  | CommandReceiptStore.CommandReceiptStoreV2
> =>
  Layer.effect(ThreadManagementService, make).pipe(
    Layer.provide(
      Layer.succeed(ThreadManagementIdleOutcomeOptions, {
        maxUnpersistedIdleOutcomes:
          options?.maxUnpersistedIdleOutcomes ?? MAX_IDLE_INTERRUPT_RECEIPTS,
        maxUnpersistedIdleOutcomeRetries:
          options?.maxUnpersistedIdleOutcomeRetries ?? DEFAULT_UNPERSISTED_IDLE_OUTCOME_RETRIES,
        maxUnpersistedIdleOutcomeFlushBatch:
          options?.maxUnpersistedIdleOutcomeFlushBatch ??
          DEFAULT_UNPERSISTED_IDLE_OUTCOME_FLUSH_BATCH,
      }),
    ),
    Layer.provide(layerLegacyV1ThreadImporterNoop),
    Layer.provide(layerThreadWorktreeRestoreNoop),
    Layer.provide(ThreadCommandExecutor.layer),
  );

export const layer = layerWithOptions();

export const layerWithLegacyImporter: Layer.Layer<
  ThreadManagementService,
  never,
  | LegacyV1ThreadImporter.LegacyV1ThreadImporter
  | ThreadWorktreeRestore
  | Orchestrator.OrchestratorV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerSettings.ServerSettingsService
  | CommandReceiptStore.CommandReceiptStoreV2
> = Layer.effect(ThreadManagementService, make).pipe(Layer.provide(ThreadCommandExecutor.layer));
