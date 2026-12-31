import { resolveProjectAutoResumeLimitedThreads } from "@t3tools/shared/projectSettings";
import { AgentScope } from "@t3tools/shared/AgentScope";
import {
  quotaLineage,
  quotaScheduleDue,
  quotaThreadBlocked,
  quotaThreadClosed,
} from "./usageLimitRecovery.ts";
import {
  classifyCodexManagedError,
  isCodexRejectedAudioInput,
} from "../provider/CodexManagedErrors.ts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import {
  CommandId,
  DEFAULT_ENVIRONMENT_PROFILE,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  latestProviderTurnForAttempt,
  withMessageSenderNote,
  type CheckpointId,
  type MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  isDeliveredProviderTurn,
  isProviderDriverDisallowedForProject,
  linkOriginIsFenced,
  parseGoalCommand,
  readProjectProfileOverride,
  resolveProviderInstanceDriver,
  RunId,
  RunAttemptId,
  NodeId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import * as RemoteGitAdapter from "../workspace/RemoteGitAdapter.ts";
import * as RemoteProfileSkills from "../workspace/RemoteProfileSkills.ts";
import * as ServerConfig from "../config.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "./Adapters/ClaudeAdapterV2.ts";
import { withTurnStartReservation, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as PrivateMemoryThreads from "../memory/PrivateMemoryThreads.ts";
import * as CrossProjectMemory from "../memory/CrossProjectMemory.ts";
import * as ProfileRoamingService from "../environment/ProfileRoamingService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  makeRestoreMissingWorktree,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as RetiredLegacyRunnerGuard from "../workspace/RetiredLegacyRunnerGuard.ts";
import * as EventSink from "./EventSink.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { canForkBusySourceNatively, isActiveRun } from "./CommandPolicy.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  historyCost,
  attachmentTokenAllowance,
  estimateTextTokens,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
} from "@t3tools/provider-core/server/handoffBudget";
import {
  deliverContextHandoffs,
  isSlashCommandMessage,
  withInlineContext,
} from "./ContextHandoffDelivery.ts";
import {
  BUILTIN_MCP_OUTPUT_SCHEMA_UNAVAILABLE,
  isBuiltinMcpDisabledByEnv,
  isProviderCommand,
  outputInstructions,
} from "./runOutput.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { restartSteerPrompt } from "./restartSteerPrompt.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { RemoteWorkspaceStopError } from "./ProviderTurnControlService.ts";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  ContextHandoffBackgroundWorkError,
  knownProviderFailureMessage,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  cohortWasStopped,
  pendingStoppedDelegatedTasks,
  restartCancelledBackgroundWorkNote,
  stoppedDelegatedTasksNote,
} from "./RestartBackgroundNote.ts";

export class ProviderTurnStartError extends Schema.TaggedError<ProviderTurnStartError>()(
  "ProviderTurnStartError",
  {
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    attemptId: Schema.optional(RunAttemptId),
    rootNodeId: Schema.optional(NodeId),
  },
) {}

class WorktreeSetupScriptFailedError extends Schema.TaggedError<WorktreeSetupScriptFailedError>()(
  "WorktreeSetupScriptFailedError",
  { worktreePath: Schema.String, exitCode: Schema.NullOr(Schema.Number) },
) {
  override get message(): string {
    return `Setup script exited with ${this.exitCode ?? "no exit code"} in '${this.worktreePath}'.`;
  }
}

class RemoteWorkspaceCapabilityError extends Schema.TaggedError<
  RemoteWorkspaceCapabilityError,
  { readonly brand: unique symbol }
>()("RemoteWorkspaceCapabilityError", {
  code: Schema.Literals([
    "remote_mcp_disabled",
    "remote_structured_output_unavailable",
    "remote_provider_unavailable",
  ]),
}) {
  override get message(): string {
    switch (this.code) {
      case "remote_mcp_disabled":
        return "Remote workspaces require built-in MCP, which is disabled on this server.";
      case "remote_structured_output_unavailable":
        return "Remote workspaces don't support structured output. Retry without an output schema.";
      case "remote_provider_unavailable":
        return "The selected provider instance is unavailable for remote workspaces. Choose a supported instance.";
    }
  }
}

class RetiredLegacyRunnerProjectError extends Schema.TaggedError<
  RetiredLegacyRunnerProjectError,
  { readonly brand: unique symbol }
>()("RetiredLegacyRunnerProjectError", {}) {
  override get message(): string {
    return RetiredLegacyRunnerGuard.RETIRED_LEGACY_RUNNER_PROJECT_ERROR;
  }
}

/** Runs that ended without completing: their provider turn may still project as running. */
const NON_COMPLETING_TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export function abandonedProviderTurns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
) {
  const attemptsByRun = Map.groupBy(projection.attempts, (attempt) => attempt.runId);
  const abandonedRuns = new Map<string | null, OrchestrationV2Run>();
  for (const previous of projection.runs) {
    if (
      previous.ordinal >= run.ordinal ||
      previous.providerThreadId !== providerThreadId ||
      !NON_COMPLETING_TERMINAL_RUN_STATUSES.has(previous.status)
    ) {
      continue;
    }
    if (previous.activeAttemptId !== null) {
      abandonedRuns.set(previous.activeAttemptId, previous);
    }
    for (const attempt of attemptsByRun.get(previous.id) ?? []) {
      abandonedRuns.set(attempt.id, previous);
    }
  }
  return projection.providerTurns.flatMap((turn) => {
    const previous = abandonedRuns.get(turn.runAttemptId);
    return turn.providerThreadId === providerThreadId &&
      turn.status === "running" &&
      previous !== undefined
      ? [{ turn, run: previous }]
      : [];
  });
}

/**
 * The run whose ready end checkpoint is still the baseline before `run`: the last run, when every
 * run since is a queued message steered into it while it ran, after anything that message did.
 */
export const findBaselineSourceOrdinal = Effect.fn("findBaselineSourceOrdinal")(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: Pick<OrchestrationV2Run, "ordinal">,
  readPrompt: (messageId: MessageId) => Effect.Effect<OrchestrationV2TurnItem | null>,
  readCheckpoints: (
    id: CheckpointId,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "checkpoints">>,
) {
  const owners: Array<RunId | null> = [];
  // Runs come in ordinal order; a missing ordinal is a queued run that started late.
  let index = runs.findLastIndex((candidate) => candidate.ordinal < run.ordinal);
  for (let ordinal = run.ordinal - 1; runs[index]?.ordinal === ordinal; ordinal -= 1, index -= 1) {
    const previous = runs[index]!;
    const prompt =
      previous.status === "cancelled" && previous.checkpointId === null
        ? yield* readPrompt(previous.userMessageId)
        : null;
    if (prompt?.type === "user_message" && prompt.inputIntent === "promoted_queued_to_steer") {
      owners.push(prompt.runId);
      continue;
    }
    const [checkpoint] =
      owners.length > 0 &&
      owners.every((owner) => owner === previous.id) &&
      previous.checkpointId !== null &&
      ["completed", "interrupted", "cancelled"].includes(previous.status)
        ? (yield* readCheckpoints(previous.checkpointId)).checkpoints
        : [];
    return checkpoint?.status === "ready" &&
      checkpoint.runId === previous.id &&
      checkpoint.appRunOrdinal === ordinal
      ? ordinal
      : undefined;
  }
  return undefined;
});

const CUT_TURN_SETTLED = "cut-turn-settled";

/**
 * The previous run's cancelled or interrupted turn when no adapter said whether it kept the
 * request. A Stop settles a cancelled turn as it ends; a restart cancels the turn with no adapter
 * left to tell, and an interrupted turn the adapter only remembered in memory is lost with its session.
 */
function unsettledStoppedProviderTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">,
) {
  const previous = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.ordinal < run.ordinal &&
      candidate.providerThreadId === providerThread.id &&
      candidate.startedAt !== null &&
      (latest === undefined || candidate.ordinal > latest.ordinal)
        ? candidate
        : latest,
    undefined,
  );
  if (
    (previous?.status !== "cancelled" && previous?.status !== "interrupted") ||
    previous.activeAttemptId === null
  )
    return undefined;
  const turn = projection.providerTurns.findLast(
    (candidate) =>
      candidate.runAttemptId === previous.activeAttemptId &&
      candidate.providerThreadId === providerThread.id,
  );
  const nativeTurnId = turn?.nativeTurnRef?.nativeId;
  if (
    turn === undefined ||
    nativeTurnId == null ||
    (turn.status !== "cancelled" && turn.status !== "interrupted") ||
    turn.promptDropped === true ||
    (turn.nativeThreadRef !== undefined &&
      turn.nativeThreadRef.nativeId !== providerThread.nativeThreadRef?.nativeId)
  )
    return undefined;
  return { run: previous, turn, nativeTurnId };
}

export const isProviderTurnStartError = Schema.is(ProviderTurnStartError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const isProviderAdapterOpenSessionError = Schema.is(
  ProviderAdapter.ProviderAdapterOpenSessionError,
);

/**
 * Claude refuses these before it reads the prompt: replacing a process running background work,
 * launch arguments whose appended system prompt or settings cannot be read, or MCP registration
 * that never answers while the query opens. A query that ends before the turn attaches (such as a
 * rejected resume point) never received the prompt either.
 */
const PROMPT_REFUSAL_TAGS = [
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  "ClaudeAppendSystemPromptFileError",
  "ClaudeAppendSystemPromptMissingValueError",
  "ClaudeSettingsLaunchArgError",
  "ClaudeMcpRegistrationTimeoutError",
] as const;

const promptByteLength = (text: string) => Buffer.byteLength(JSON.stringify(text));

const refusedBeforePrompt = (error: unknown): boolean =>
  PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (isProviderAdapterTurnStartError(error) && error.refusedBeforePrompt === true) ||
  (isProviderAdapterProtocolError(error) &&
    error.driver === CLAUDE_PROVIDER &&
    error.detail === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL) ||
  (Predicate.hasProperty(error, "cause") && refusedBeforePrompt(error.cause));

// The provider may have acted on a request it never answered, so a retry could duplicate it.
const OUTCOME_UNKNOWN_TAGS = ["CodexAppServerUnresponsiveError"] as const;

const outcomeUnknown = (error: unknown): boolean =>
  OUTCOME_UNKNOWN_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && outcomeUnknown(error.cause));

/**
 * Whether a non-truncating provider's native session lost the conversation kept before `run`.
 * Rollback resets it: the newest accepted turn was rolled back (works without legacy-missing
 * native ids) or ran under another native id (rollback of runs the provider never accepted).
 */
const nativeSessionMissesKeptTurns = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "providerTurns" | "contextHandoffs"
  >,
  providerThread: OrchestrationV2ProviderThread,
  run: OrchestrationV2Run,
): boolean => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return false;
  const acceptedAttemptIds = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const accepted = projection.attempts.filter((attempt) => acceptedAttemptIds.has(attempt.id));
  const runsById = new Map(projection.runs.map((source) => [source.id, source]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) =>
    runsById.get(attempt.runId)?.ordinal ?? 0;
  const newest = accepted
    .filter((attempt) => attempt.providerThreadId === providerThread.id)
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal)
    .at(-1);
  if (newest === undefined) return false;
  // Inherited fork history is kept even when every local run was rolled back.
  const keepsHistory =
    (projection.thread.forkedFrom?.type === "run" && projection.thread.lineage.sideChat !== true) ||
    accepted.some((attempt) => {
      const source = runsById.get(attempt.runId);
      return (
        source !== undefined && source.ordinal < run.ordinal && source.status !== "rolled_back"
      );
    });
  return (
    keepsHistory &&
    (runsById.get(newest.runId)?.status === "rolled_back" ||
      (newest.nativeThreadId !== undefined && newest.nativeThreadId !== nativeId)) &&
    !projection.contextHandoffs.some(
      (handoff) =>
        handoff.toProviderThreadId === providerThread.id &&
        handoff.delivery?.nativeThreadId === nativeId &&
        handoff.delivery.status !== "pending",
    )
  );
};

/** Missing execution records cannot be repaired by retrying a start. */
export class ProviderTurnStartRunStateMissingError extends Schema.TaggedError<ProviderTurnStartRunStateMissingError>()(
  "ProviderTurnStartRunStateMissingError",
  {
    runId: RunId,
  },
) {}

export const isProviderTurnStartRunStateMissingError = Schema.is(
  ProviderTurnStartRunStateMissingError,
);

const RESUME_PROMPT = "Continue where you left off.";

const START_GAVE_UP_MESSAGE =
  "zxcz Code could not start this turn. Send the message again; if it keeps failing, check the server logs.";

const startFailureMessage = (error: Error): string => {
  const nestedCause = "cause" in error ? error.cause : undefined;
  return (
    knownProviderFailureMessage(error) ??
    (nestedCause instanceof Error
      ? nestedCause.message
      : typeof nestedCause === "string"
        ? nestedCause
        : error.message)
  );
};

const joinRecoveryFailures = (providerFailure: string, remoteStopFailure: string): string => {
  const providerText = providerFailure.trim();
  const remoteText = remoteStopFailure.trim();
  if (providerText.length === 0) return remoteText;
  if (remoteText.length === 0) return providerText;
  const separator = /[.!?]$/.test(providerText) ? " " : "; ";
  return `${providerText}${separator}${remoteText}`;
};

export interface ProviderTurnStartServiceV2Shape {
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly willRetry?: boolean;
  }) => Effect.Effect<void, ProviderTurnStartError>;
  readonly failStartingRun: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly rootNodeId: NodeId;
    readonly message?: string;
  }) => Effect.Effect<void, ProviderTurnStartError | ProviderTurnStartRunStateMissingError>;
}

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectService.ProjectService
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | ProviderAuthService.ProviderAuthService
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | TaskFolders.TaskFolders
  | ThreadWorktreeRestore
> = Layer.effect(
  ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const inWorkspace = <A, E>(
      effect: Effect.Effect<A, E, ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path>,
    ) =>
      effect.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    const projects = yield* ProjectService.ProjectService;
    const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;

    const canStartOwnedRun = Effect.fn("ProviderTurnStartService.canStartOwnedRun")(function* (
      run: OrchestrationV2Run,
      threadAtStartup: OrchestrationV2ThreadProjection["thread"],
    ) {
      if (
        run.workflowOwner !== undefined &&
        run.workflowOwnerLocal === true &&
        !(yield* projectionStore.workflowOwnerIsActive(run.workflowOwner))
      )
        return false;
      if (run.usageLimitContinuationOfRunId === undefined) return true;
      const state = yield* projectionStore.getThreadRecords(run.threadId, [
        "runs",
        "runtimeRequests",
      ]);
      const source = state.runs.find(({ id }) => id === run.usageLimitContinuationOfRunId);
      const recovery = state.thread.limitRecovery;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (
        source?.status !== "failed" ||
        recovery == null ||
        recovery.runId !== source.id ||
        recovery.requestId !== run.quotaRecoveryRequestId ||
        state.thread.projectId !== threadAtStartup.projectId ||
        state.thread.worktreePath !== threadAtStartup.worktreePath ||
        state.thread.branch !== threadAtStartup.branch ||
        quotaThreadBlocked(state, source, now, run)
      )
        return false;
      const { parentThreadId, relationshipToParent } = state.thread.lineage;
      if (
        relationshipToParent === "subagent" &&
        parentThreadId !== null &&
        quotaThreadClosed(yield* projectionStore.getThread(parentThreadId))
      )
        return false;
      const inheritedEnabled =
        recovery.source !== "inherited" ||
        resolveProjectAutoResumeLimitedThreads(
          yield* settings.getSettings,
          state.thread.projectId,
          settings.managedPolicy,
        );
      return (
        quotaScheduleDue(recovery, inheritedEnabled, quotaLineage(source), now) &&
        !(yield* projectionStore.quotaRecoveryHasNewerInput(run.threadId, source.id))
      );
    });
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const agentScope = yield* AgentScope;
    const privateMemory = Option.getOrUndefined(
      yield* Effect.serviceOption(PrivateMemoryThreads.PrivateMemoryThreads),
    );
    const memoryBank = Option.getOrUndefined(
      yield* Effect.serviceOption(CrossProjectMemory.CrossProjectMemory),
    );
    const profileRoaming = Option.getOrUndefined(
      yield* Effect.serviceOption(ProfileRoamingService.ProfileRoamingService),
    );
    const restoreMissingWorktree = yield* makeRestoreMissingWorktree;
    const worktreeRestore = yield* ThreadWorktreeRestore;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;

    // Build draining callbacks outside startup scope so they cannot retain full thread history.
    const makeRunControls = (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: OrchestrationV2RunAttempt["id"];
      readonly providerThreadId: OrchestrationV2ProviderThread["id"];
      readonly runOrdinal: number;
      readonly worktreePath: string | null;
      readonly inheritedBackgroundTurnItems: ReturnType<
        typeof RunExecutionService.selectInheritedBackgroundTurnItems
      >;
    }) => {
      const isCurrentAttemptIn = (statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
        projectionStore
          .getRun(input.threadId, input.runId)
          .pipe(
            Effect.map(
              (run) => run?.activeAttemptId === input.attemptId && statuses.includes(run.status),
            ),
          );
      const isCurrentAttemptInStatus = (expectedStatus: OrchestrationV2Run["status"]) =>
        isCurrentAttemptIn([expectedStatus]);
      return {
        isCurrentAttemptInStatus,
        loadInheritedBackgroundTurnItems: () =>
          projectionStore
            .getInheritedBackgroundTurnItems(
              input.threadId,
              input.providerThreadId,
              input.runOrdinal,
            )
            .pipe(Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems))),
        shouldStartProviderTurn: () => isCurrentAttemptInStatus("running"),
        shouldFinalizeRun: () => isCurrentAttemptIn(["starting", "running"]),
        hasUnpairedRunInterruptRequest: () =>
          projectionStore
            .hasUnpairedRunInterruptRequest(
              input.threadId,
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-request",
              }),
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-result",
              }),
            )
            .pipe(Effect.catchCause(() => Effect.succeed(false))),
        hasWorkspaceMoved: () =>
          projectionStore.findThread(input.threadId).pipe(
            Effect.map(
              (current) => current !== null && current.worktreePath !== input.worktreePath,
            ),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
        loadUnsettledWork: (threadId: ThreadId, nodeIds: ReadonlyArray<NodeId>) =>
          projectionStore
            .getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
              nodeIds,
              subagentIds: nodeIds,
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed({ subagents: [], nodes: [], turnItems: [] }),
              }),
            ),
        loadRunInterruptReason: () =>
          projectionStore
            .getThreadRecords(input.threadId, ["turnItems"], {
              turnItemTypes: ["run_interrupt_request"],
              turnItemRunIds: [input.runId],
            })
            .pipe(
              Effect.map(({ turnItems }) => {
                const request = turnItems.find((item) => item.type === "run_interrupt_request");
                return request?.type === "run_interrupt_request" ? request.message : undefined;
              }),
              Effect.catchCause(() => Effect.undefined),
            ),
      };
    };

    const makeDeliverySession = (
      session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      startWithHandoffs: (
        input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        compact?: boolean,
      ) => ReturnType<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>,
    ) => {
      let deliver: typeof startWithHandoffs | undefined = startWithHandoffs;
      const start = (
        input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        compact = false,
      ) =>
        Effect.suspend(() => {
          if (deliver !== undefined) return deliver(input, compact);
          return compact && session.compactThread !== undefined
            ? session.compactThread(input)
            : session.startTurn(input);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              deliver = undefined;
            }),
          ),
        );
      return {
        ...session,
        startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
        // Pending context can prompt a resume, so even a session without native resume takes one.
        resumeTurn: (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
          session.resumeTurn === undefined && deliver === undefined
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: input.threadId,
                  providerThreadId: input.providerThread.id,
                  runId: input.runId,
                  cause: new ProviderAdapter.ProviderResumeUnsupportedError({
                    driver: session.driver,
                    providerThreadId: input.providerThread.id,
                  }),
                }),
              )
            : start(ProviderAdapter.resumeTurnInput(input)),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (input: Parameters<typeof session.startTurn>[0]) => start(input, true),
            }),
      };
    };

    const settleRunBeforeStart = Effect.fn("orchestrationV2.providerTurnStart.settleBeforeStart")(
      function* (input: {
        readonly run: OrchestrationV2Run;
        readonly rootNode: OrchestrationV2ExecutionNode;
        readonly attempt: OrchestrationV2RunAttempt;
        readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly signal: string;
        readonly status: "completed" | "failed";
        readonly now: DateTime.Utc;
        readonly startedAt?: DateTime.Utc;
        readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
        readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
        readonly item:
          | Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "type" | "title" | "failure">
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
              "type" | "title" | "input" | "output" | "exitCode"
            >;
        readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
      }) {
        const { run, rootNode, attempt, turnItems, now, status } = input;
        const runId = run.id;
        const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
        const item: OrchestrationV2TurnItem = {
          id: idAllocator.derive.runSignalTurnItem({ runId, signal: input.signal }),
          threadId: run.threadId,
          runId,
          nodeId: rootNode.id,
          providerThreadId: input.itemProviderThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal:
            Math.max(
              0,
              ...turnItems.filter((item) => item.runId === runId).map((item) => item.ordinal),
            ) + 1,
          status,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...input.item,
        };
        const eventPayloads = [
          { type: "turn-item.updated", payload: item },
          { type: "run.updated", payload: { ...run, status, ...started, completedAt: now } },
          {
            type: "run-attempt.updated",
            payload: { ...attempt, status, ...started, completedAt: now },
          },
          {
            type: "node.updated",
            payload: { ...rootNode, status, ...started, completedAt: now },
          },
          ...(input.providerThreadUpdate === undefined
            ? []
            : [
                {
                  type: "provider-thread.updated" as const,
                  payload: input.providerThreadUpdate,
                },
              ]),
        ] as const;
        const events = yield* Effect.forEach(eventPayloads, (event) =>
          Effect.gen(function* () {
            return {
              ...event,
              id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
              threadId: run.threadId,
              runId,
              nodeId: rootNode.id,
              providerInstanceId: input.providerInstanceId,
              occurredAt: now,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        const written = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events,
        });
        // A steering restart that cannot start still ends a run whose earlier turns counted.
        if (written.committed) {
          yield* turnAnalytics.runSettled({
            runId,
            status,
            completedAt: now,
            childrenRunning: false,
          });
        }
      },
    );

    const failedUnstartedWakeAttempts = new Set<RunAttemptId>();

    const settleDisposedUnstartedWake = Effect.fn(
      "ProviderTurnStartService.settleDisposedUnstartedWake",
    )(function* (
      projection: Pick<
        OrchestrationV2ThreadProjection,
        "thread" | "runs" | "nodes" | "attempts" | "messages" | "providerTurns"
      >,
      run: OrchestrationV2Run,
    ) {
      // Retry recovery when an unstarted delegated wake failed its abort write earlier.
      const runMessage = projection.messages.find(
        (candidate) => candidate.id === run.userMessageId,
      );
      if (
        runMessage?.delegatedCompletion === undefined ||
        run.rootNodeId === null ||
        run.activeAttemptId === null
      ) {
        return;
      }
      const recordedAbortFailure = failedUnstartedWakeAttempts.has(run.activeAttemptId);
      const attemptProviderTurns = projection.providerTurns.filter(
        (turn) => turn.runAttemptId === run.activeAttemptId,
      );
      if (!recordedAbortFailure && attemptProviderTurns.length > 0) {
        return;
      }
      const parentRun = projection.runs.find(
        (candidate) => candidate.id === runMessage.delegatedCompletion!.parentRunId,
      );
      const cohort = parentRun?.delegatedCompletion;
      const disposed =
        cohort !== undefined &&
        (cohort.delivery == null ||
          cohort.delivery.messageId !== runMessage.id ||
          cohort.delivery.taskIds.length === 0);
      if (!disposed && !recordedAbortFailure) return;
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      if (rootNode === undefined || attempt === undefined) return;
      const abortedAt = yield* DateTime.now;
      const providerTurnAbortEvents: Array<OrchestrationV2DomainEvent> = [];
      for (const providerTurn of attemptProviderTurns) {
        if (providerTurn.status !== "pending" && providerTurn.status !== "running") continue;
        providerTurnAbortEvents.push({
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "provider-turn.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: abortedAt,
          payload: {
            ...providerTurn,
            status: "interrupted",
            completedAt: abortedAt,
            promptDropped: true,
          },
        });
      }
      const written = yield* eventSink.writeIfRunCurrent({
        threadId: projection.thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus: "running",
        events: [
          ...providerTurnAbortEvents,
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: abortedAt,
            payload: {
              ...attempt,
              status: "interrupted",
              completedAt: abortedAt,
            },
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: abortedAt,
            payload: {
              ...rootNode,
              status: "interrupted",
              completedAt: abortedAt,
            },
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "run.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: abortedAt,
            payload: {
              ...run,
              status: "interrupted",
              completedAt: abortedAt,
            },
          },
        ],
      });
      failedUnstartedWakeAttempts.delete(attempt.id);
      if (written.committed) {
        yield* turnAnalytics
          .runSettled({
            runId: run.id,
            status: "interrupted",
            completedAt: abortedAt,
            childrenRunning: false,
          })
          .pipe(Effect.ignore);
      }
    });

    const start = Effect.fn("orchestrationV2.providerTurnStart.start")(function* (
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly willRetry?: boolean;
      },
      captureStartingRun: (run: OrchestrationV2Run) => void,
      onAbortWriteFailed: () => void,
      lease: { release?: () => void; transferred?: boolean },
    ) {
      const { runId, threadId } = input;
      const projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (run.status === "running") {
        yield* settleDisposedUnstartedWake(projection, run);
        return;
      }
      if (run.status !== "starting") {
        return;
      }
      captureStartingRun(run);
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      const checkpointScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === rootNode?.checkpointScopeId,
      );
      // Older versions also stored subagent replies as history handoffs. Their
      // queued completion messages carry the results without a history budget.
      const subagentResultTransfers = new Set(
        projection.contextTransfers
          .filter((transfer) => transfer.type === "subagent_result")
          .map((transfer) => transfer.id),
      );
      const isPendingForRun = (handoff: OrchestrationV2ContextHandoff, anyProviderThread = false) =>
        handoff.status === "ready" &&
        (handoff.targetRunId === run.id ||
          ((anyProviderThread || handoff.toProviderThreadId === run.providerThreadId) &&
            projection.runs.some(
              (source) =>
                source.id === handoff.targetRunId &&
                // A settled delivery retires history of this thread: the session that took it
                // holds it, and a fresh session starts from a full summary of the thread. That
                // summary lacks another thread's history (a fork source, a merge-back).
                (((source.status === "failed" ||
                  source.status === "interrupted" ||
                  source.status === "cancelled") &&
                  !(
                    (handoff.delivery?.status === "injected" ||
                      handoff.delivery?.status === "inline") &&
                    handoff.fromProviderThreadIds.length > 0 &&
                    handoff.fromProviderThreadIds.every((id) =>
                      projection.providerThreads.some((candidate) => candidate.id === id),
                    )
                  )) ||
                  (source.status === "completed" &&
                    handoff.delivery === undefined &&
                    // Slash command turns defer history to the next turn.
                    projection.messages.some(
                      (message) =>
                        message.id === source.userMessageId && isSlashCommandMessage(message),
                    ))),
            )));
      const isSideChatHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        projection.thread.lineage.sideChat === true &&
        ContextHandoffService.isSideChatContextHandoff(handoff);
      const handoffs = projection.contextHandoffs.filter(
        (handoff) =>
          !isSideChatHandoff(handoff) &&
          (handoff.transferId == null || !subagentResultTransfers.has(handoff.transferId)) &&
          isPendingForRun(handoff),
      );
      // Carried forward until a provider turn accepts them, also after a provider switch. A fresh
      // session starts without them, and an unscheduled fresh run retires them. A schedule's fresh
      // run is a side conversation, so the thread's next turn still gets them.
      const carriedSideChatHandoffs = projection.contextHandoffs.filter(
        (handoff) =>
          isSideChatHandoff(handoff) &&
          handoff.delivery === undefined &&
          isPendingForRun(handoff, true),
      );
      const sideChatHandoff = run.freshContext === true ? undefined : carriedSideChatHandoffs[0];
      const nativeForkTransfer = projection.contextTransfers.find(
        (transfer) =>
          transfer.type === "fork" &&
          transfer.targetThreadId === input.threadId &&
          transfer.targetRunId === run.id &&
          transfer.status === "pending" &&
          transfer.resolution === null,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        message === undefined ||
        checkpointScope === undefined
      ) {
        return yield* new ProviderTurnStartError({
          runId,
          cause: `Run ${runId} is missing its execution projection state.`,
        });
      }
      if (
        carriedSideChatHandoffs.length > 0 &&
        run.freshContext === true &&
        !isScheduledFreshRun(run, projection.turnItems)
      ) {
        const updatedAt = yield* DateTime.now;
        const retired = yield* eventSink.writeIfRunCurrent({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(carriedSideChatHandoffs, (handoff) =>
            Effect.map(idAllocator.allocate.event({ threadId: projection.thread.id }), (id) => ({
              id,
              type: "context-handoff.updated" as const,
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: updatedAt,
              payload: { ...handoff, status: "superseded" as const, updatedAt },
            })),
          ),
        });
        if (!retired.committed) return;
      }
      const manualResume =
        run.manualContinuationOfRunId !== undefined && attempt.reason !== "steering_restart";
      const resumeSource = manualResume
        ? unsentManualContinuationSource(run, projection)
        : undefined;
      const unsentResumeMessage =
        resumeSource !== undefined
          ? projection.messages.find((source) => source.id === resumeSource.userMessageId)
          : undefined;
      const providerMessage = unsentResumeMessage ?? message;
      const compactCommand =
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trim().toLowerCase() === "/compact";
      const settleStartFailure = Effect.fn("ProviderTurnStartService.settleStartFailure")(
        function* (failed: {
          readonly signal: string;
          readonly title: string;
          readonly error: Error;
          readonly message?: string;
        }) {
          yield* settleRunBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: failed.signal,
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: failed.title,
              failure: makeProviderFailure({
                cause: failed.error,
                message: failed.message ?? startFailureMessage(failed.error),
                class: "provider_error",
              }),
            },
          });
        },
      );
      if (
        !(yield* canStartOwnedRun(run, projection.thread).pipe(Effect.orElseSucceed(() => false)))
      ) {
        yield* settleStartFailure({
          signal: "stale-automatic-turn",
          title: "Automatic turn superseded",
          error: new Error("This automatic turn is no longer current."),
        });
        return;
      }
      if (
        expandAssistantCitationsForProvider(providerMessage.text).length >
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        yield* settleRunBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "expanded-input-too-long",
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Message is too long",
            failure: makeProviderFailure({
              class: "validation_error",
              message: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes. Shorten it and try again.`,
            }),
          },
        });
        return;
      }
      const bindings = yield* inWorkspace(RemoteBinding.loadBindings()).pipe(Effect.option);
      const routes =
        providerSessions.remoteRoutes instanceof RemoteBinding.RemoteRoutes
          ? providerSessions.remoteRoutes
          : undefined;
      const failRemote = (code?: RemoteWorkspaceCapabilityError["code"]) => {
        routes?.markRemote(threadId);
        return settleStartFailure({
          signal: "remote-unavailable",
          title: "Remote workspace unavailable",
          error:
            code === undefined
              ? new Error(
                  "Remote workspace unavailable or unauthorized. Check the binding, placeholder, access and runner.",
                )
              : new RemoteWorkspaceCapabilityError({ code }),
        });
      };
      if (Option.isNone(bindings)) return yield* failRemote();
      const { projectId, lineage, worktreePath } = projection.thread;
      const currentSettingsForIsolation = yield* settings.getSettings.pipe(Effect.result);
      if (currentSettingsForIsolation._tag === "Failure") {
        yield* settleStartFailure({
          signal: "provider-disallowed-for-project",
          title: "Provider not permitted for this project",
          error: currentSettingsForIsolation.failure,
          message: "Unable to verify project provider permissions.",
        });
        return;
      }
      const effectiveDriver =
        providerThread.driver ??
        resolveProviderInstanceDriver(currentSettingsForIsolation.success, run.providerInstanceId);
      const bindingDisallowedProviders = RemoteBinding.extractBindingDisallowedProviders(
        bindings.value,
        projectId,
      );
      if (
        isProviderDriverDisallowedForProject(
          currentSettingsForIsolation.success,
          projectId,
          effectiveDriver,
          bindingDisallowedProviders,
        )
      ) {
        const message = `Provider driver '${effectiveDriver}' is not permitted for this project.`;
        yield* settleStartFailure({
          signal: "provider-disallowed-for-project",
          title: "Provider not permitted for this project",
          error: new Error(message),
          message,
        });
        return;
      }
      if (RetiredLegacyRunnerGuard.isRetiredLegacyRunnerProject(bindings.value, projectId)) {
        routes?.markRemote(threadId);
        yield* settleStartFailure({
          signal: "retired-legacy-runner-project",
          title: "Legacy remote workspace runner was removed",
          error: new RetiredLegacyRunnerProjectError({}),
          message: RetiredLegacyRunnerGuard.RETIRED_LEGACY_RUNNER_PROJECT_ERROR,
        });
        return;
      }
      const projectRecord = Option.getOrUndefined(
        yield* projects.getById(projectId, { includeDeleted: true }),
      );
      const cwd = projectRecord?.workspaceRoot;
      const isRemoteBound = projection.thread.remoteWorkspaceBound === true;
      const hasParent = lineage.parentThreadId !== null;
      const parentThread =
        hasParent &&
        (isRemoteBound ||
          Object.keys(bindings.value).length > 0 ||
          RemoteBinding.isRemotePlaceholderPath(cwd))
          ? yield* projectionStore
              .findThread(lineage.parentThreadId!)
              .pipe(Effect.orElseSucceed(() => null))
          : null;
      const isRemoteProjectTarget =
        isRemoteBound ||
        Object.hasOwn(bindings.value, projectId) ||
        RemoteBinding.isRemotePlaceholderPath(cwd);
      const isParallelRemoteChild =
        isRemoteProjectTarget &&
        hasParent &&
        parentThread !== null &&
        parentThread.projectId === projectId &&
        projection.thread.delegatedFrom == null;
      const explicitRemoteWorktreeRequested = worktreePath !== null && isRemoteProjectTarget;
      let remoteManagedWorktreesSupported = false;
      if ((explicitRemoteWorktreeRequested || isParallelRemoteChild) && cwd !== undefined) {
        const probeResult = yield* inWorkspace(
          RemoteGitAdapter.probeRemoteManagedWorktreesSupportedIfRemote(cwd),
        ).pipe(Effect.option);
        remoteManagedWorktreesSupported = Option.isSome(probeResult) && probeResult.value === true;
      }
      const wantsRemoteWorktree =
        explicitRemoteWorktreeRequested ||
        (isParallelRemoteChild && remoteManagedWorktreesSupported);
      const selected = yield* Effect.try({
        try: () =>
          RemoteBinding.selectBinding(
            bindings.value,
            projectId,
            parentThread?.projectId ?? null,
            cwd,
            worktreePath !== null,
            {
              delegated: projection.thread.delegatedFrom != null,
              parentMissing: hasParent && parentThread === null,
              allowChildWriteHandoff:
                hasParent &&
                parentThread !== null &&
                parentThread.projectId === projectId &&
                projection.thread.delegatedFrom == null,
              allowCrossProjectDelegate:
                isRemoteBound &&
                projection.thread.crossProjectDelegated === true &&
                projection.thread.remoteDelegateTargetDigest !== undefined &&
                hasParent &&
                parentThread !== null &&
                parentThread.projectId !== projectId &&
                parentThread.lineage.parentThreadId === null &&
                parentThread.delegatedFrom == null &&
                parentThread.linkOrigin == null &&
                projection.thread.delegatedFrom == null &&
                projection.thread.linkOrigin == null,
              activeParentBinding: hasParent
                ? routes?.activeBinding(lineage.parentThreadId!)
                : undefined,
              expectedDelegateTargetDigest: projection.thread.remoteDelegateTargetDigest,
              requireRemote: isRemoteBound,
              ...(wantsRemoteWorktree
                ? {
                    isolation: "remote_worktree" as const,
                    managedWorktreesSupported: remoteManagedWorktreesSupported,
                  }
                : {}),
            },
          ),
        catch: (cause) =>
          cause instanceof Error &&
          cause.message === RemoteBinding.REMOTE_MANAGED_WORKTREES_UNSUPPORTED_MESSAGE
            ? cause
            : RemoteBinding.unavailable(),
      }).pipe(Effect.result);
      if (selected._tag === "Failure") {
        if (selected.failure instanceof Error) {
          routes?.markRemote(threadId);
          return yield* settleStartFailure({
            signal: "remote-unavailable",
            title: "Remote workspace unavailable",
            error: selected.failure,
            message: selected.failure.message,
          });
        }
        return yield* failRemote();
      }
      const remote = selected.success;
      if (!remote && routes?.isKnownRemote(threadId)) return yield* failRemote();
      if (remote) {
        if (!routes || !cwd || projectRecord?.deletedAt != null) return yield* failRemote();
        if (isBuiltinMcpDisabledByEnv()) return yield* failRemote("remote_mcp_disabled");
        if (run.outputSchema !== undefined)
          return yield* failRemote("remote_structured_output_unavailable");
        if (
          !providerSessions.remoteSupported ||
          !(yield* providerSessions.remoteSupported(run.providerInstanceId))
        )
          return yield* failRemote("remote_provider_unavailable");
      }
      if (
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trimStart().startsWith("/")
      ) {
        const isEmptyCompaction = compactCommand && !projection.hasConversation;
        // Preparation may select a new provider; account commands still target the last native session.
        const nativeThreads = new Map(
          projection.providerThreads
            .filter(
              (candidate) => candidate.ownerNodeId === null && candidate.nativeThreadRef !== null,
            )
            .map((candidate) => [candidate.id, candidate]),
        );
        const previousNativeRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
          (previous, candidate) =>
            candidate.ordinal < run.ordinal &&
            candidate.providerThreadId !== null &&
            nativeThreads.has(candidate.providerThreadId) &&
            (previous === undefined || candidate.ordinal > previous.ordinal)
              ? candidate
              : previous,
          undefined,
        );
        const nativeThread = nativeThreads.get(
          previousNativeRun?.providerThreadId ??
            projection.thread.activeProviderThreadId ??
            providerThread.id,
        );
        const authInstanceId = nativeThread?.providerInstanceId ?? run.providerInstanceId;
        const authResult = isEmptyCompaction
          ? null
          : yield* Effect.result(
              providerAuth.tryHandlePromptCommand({
                instanceId: authInstanceId,
                text: projectComposerContextForProvider({
                  text: providerMessage.text,
                  records: providerMessage.context?.records ?? [],
                }),
                hasAttachments: false,
                // A scheduled delivery keeps its task author's createdBy.
                sentByPerson:
                  providerMessage.createdBy === "user" &&
                  providerMessage.scheduledTaskId === undefined,
              }),
            );
        if (isEmptyCompaction || authResult?._tag === "Failure" || authResult?.success) {
          const now = yield* DateTime.now;
          const failure = isEmptyCompaction
            ? makeProviderFailure({
                class: "validation_error",
                message: "Start a conversation before compacting this thread.",
              })
            : authResult?._tag === "Failure"
              ? makeProviderFailure({
                  class: "permission_error",
                  message: authResult.failure.detail,
                })
              : undefined;
          const status = failure === undefined ? "completed" : "failed";
          yield* settleRunBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: isEmptyCompaction ? "empty-compaction" : "provider-sign-out",
            status,
            now,
            startedAt: now,
            providerInstanceId: authInstanceId,
            itemProviderThreadId: nativeThread?.id ?? providerThread.id,
            item:
              failure !== undefined
                ? {
                    type: "error",
                    title: isEmptyCompaction
                      ? "Cannot compact an empty thread"
                      : "Provider sign-out failed",
                    failure,
                  }
                : {
                    type: "command_execution",
                    title: "Provider signed out",
                    input: providerMessage.text.trim(),
                    output: "Provider signed out",
                    exitCode: 0,
                  },
            providerThreadUpdate: {
              ...providerThread,
              status:
                providerThread.status === "error"
                  ? "error"
                  : providerThread.nativeThreadRef === null
                    ? "not_loaded"
                    : "idle",
              updatedAt: now,
            },
          });
          return;
        }
      }
      if (
        run.outputSchema !== undefined &&
        !isProviderCommand(providerMessage) &&
        isBuiltinMcpDisabledByEnv()
      ) {
        yield* settleStartFailure({
          signal: "structured-output-unavailable",
          title: "Structured output unavailable",
          error: new Error(BUILTIN_MCP_OUTPUT_SCHEMA_UNAVAILABLE),
          message: BUILTIN_MCP_OUTPUT_SCHEMA_UNAVAILABLE,
        });
        return;
      }
      const maxRuntimeMode = settings.managedPolicy?.limits?.maxRuntimeMode;
      const restoreProjectCommands: TaskFolders.ProjectCommandsNow =
        run.projectCommandsRestricted === true
          ? "request-not-permitted"
          : (providerMessage.createdBy ?? projection.thread.createdBy) === "agent"
            ? Effect.gen(function* () {
                const askerId = providerMessage.senderThreadId ?? projection.thread.id;
                const asker = yield* projectionStore.getThreadShell(askerId).pipe(
                  Effect.map((shell) =>
                    shell === null || shell.deletedAt !== null ? null : shell,
                  ),
                  Effect.orElseSucceed(() => null),
                );
                const linkOrigin =
                  asker?.linkOrigin !== undefined && linkOriginIsFenced(asker.linkOrigin)
                    ? asker.linkOrigin
                    : projection.thread.linkOrigin;
                return TaskFolders.projectCommandsForAgent(
                  linkOrigin,
                  asker ?? { runtimeMode: "approval-required", interactionMode: "default" },
                  maxRuntimeMode,
                );
              })
            : TaskFolders.projectCommandsForLink(projection.thread.linkOrigin);
      const restoreProjectCommandsPermitted = (
        typeof restoreProjectCommands === "string"
          ? Effect.succeed(restoreProjectCommands)
          : restoreProjectCommands
      ).pipe(Effect.map((policy) => policy === "permitted"));
      const recreateResult = yield* Effect.result(
        restoreMissingWorktree(projection.thread, { projectCommands: restoreProjectCommands }),
      );
      if (recreateResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recreateResult.failure;
        yield* settleStartFailure({
          signal: "worktree-recreate-failure",
          title: "Couldn't recreate thread workspace",
          error: recreateResult.failure,
          message: recreateResult.failure.message,
        });
        return;
      }
      const recreatedBeforeDispatch = yield* worktreeRestore.takeRecreated(projection.thread.id);
      const recreated =
        recreateResult.success ??
        (recreatedBeforeDispatch?.worktreePath === projection.thread.worktreePath
          ? recreatedBeforeDispatch
          : undefined);
      if (recreated !== undefined) {
        const { project, worktreePath } = recreated;
        // Opening the setup terminal takes its own workspace lease.
        return {
          worktreeSetup: Effect.gen(function* () {
            const setupResult = yield* Effect.result(
              Effect.gen(function* () {
                if (
                  recreated.runSetupScript === false ||
                  !(yield* restoreProjectCommandsPermitted)
                ) {
                  return;
                }
                const setup = yield* setupScripts.runForThread({
                  threadId: projection.thread.id,
                  projectId: project.id,
                  projectCwd: project.workspaceRoot,
                  worktreePath,
                  canWriteCommand: restoreProjectCommandsPermitted,
                  project,
                  observeCompletion: {},
                });
                if (setup.status !== "started" || !setup.completion) return;
                if (setup.async) {
                  yield* setup.completion.pipe(Effect.forkDetach);
                } else {
                  const completion = yield* setup.completion;
                  if (completion.skipped) return;
                  if (completion.exitCode !== 0)
                    return yield* new WorktreeSetupScriptFailedError({
                      worktreePath,
                      exitCode: completion.exitCode,
                    });
                }
              }),
            );
            if (setupResult._tag === "Failure") {
              yield* settleStartFailure({
                signal: "worktree-setup-failure",
                title: "Couldn't set up restored workspace",
                error: setupResult.failure,
                message: setupResult.failure.message,
              });
              return;
            }
            yield* startWithWorkspaceLease(input);
          }),
        };
      }
      const recoveryResult = yield* Effect.result(
        projectionStore.getInheritedBackgroundTurnItems(
          projection.thread.id,
          providerThread.id,
          run.ordinal,
        ),
      );
      if (recoveryResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recoveryResult.failure;
        yield* settleStartFailure({
          signal: "runtime-recovery-read-failure",
          title: "Couldn't read thread state",
          error: recoveryResult.failure,
        });
        return;
      }
      const inheritedBackgroundTurnItems = recoveryResult.success;
      const providerSessionId = providerThread.providerSessionId;
      const runControls = makeRunControls({
        threadId: projection.thread.id,
        runId: run.id,
        attemptId: attempt.id,
        providerThreadId: providerThread.id,
        runOrdinal: run.ordinal,
        worktreePath: projection.thread.worktreePath,
        inheritedBackgroundTurnItems,
      });
      const { isCurrentAttemptInStatus } = runControls;

      const resolvedPolicy = yield* runtimePolicy
        .resolve({
          thread: projection.thread,
          modelSelection: run.modelSelection,
        })
        .pipe(Effect.result);
      if (resolvedPolicy._tag === "Failure") {
        const error = resolvedPolicy.failure;
        if (error._tag !== "RuntimePolicyAboveCeilingError") return yield* error;
        yield* settleStartFailure({
          signal: "runtime-mode-above-ceiling",
          title: "Thread mode is above the policy limit",
          error,
          message: error.message,
        });
        return;
      }
      const canContinue = privateMemory?.checkContinuation(threadId) ?? Effect.succeed(false);
      const continuation = yield* Effect.result(canContinue);
      if (continuation._tag === "Failure") {
        yield* settleStartFailure({
          signal: "private-memory-continuation-denied",
          title: "Private memory thread cannot continue",
          error: continuation.failure,
          message: continuation.failure.message,
        });
        return;
      }
      const privateThread = continuation.success;
      const abandonedTurns = abandonedProviderTurns(projection, run, providerThread.id);
      const abandoned = abandonedTurns.at(-1);
      let providerTurns = projection.providerTurns;
      if (abandoned !== undefined) {
        const { turn: abandonedTurn, run: abandonedRun } = abandoned;
        const abandonedRunIds = new Set(abandonedTurns.map((candidate) => candidate.run.id));
        const ownsAbandonedRoute = (ownerRunId: RunId | undefined) =>
          ownerRunId !== undefined && abandonedRunIds.has(ownerRunId);
        // Freeze the abandoned run's proxy before interrupting the provider so it cannot
        // issue new remote calls while provider interruption is in flight or fails.
        if (routes && !lease.release) {
          const canFreezeUnowned =
            routes.getStopTargetOwnerRunId(threadId) === null &&
            (yield* isCurrentAttemptInStatus("starting").pipe(Effect.orElseSucceed(() => false)));
          routes.fenceIfOwned(
            threadId,
            (ownerRunId) =>
              ownsAbandonedRoute(ownerRunId) || (ownerRunId === undefined && canFreezeUnowned),
          );
        }
        const liveSession = yield* providerSessions.get(providerSessionId);
        if (Option.isSome(liveSession)) {
          // The run already ended without stopping its provider — a failed start, an
          // ignored Stop, or an interrupt that never confirmed. Recover that exact
          // turn before stopping/binding remote routes or reusing its native conversation.
          const recovered = yield* Effect.result(
            liveSession.value.interruptTurn({
              providerThread,
              providerTurnId: abandonedTurn.id,
              requestRuntimeRestart: true,
            }),
          );
          if (recovered._tag === "Failure") {
            // Provider cancellation and the job stop are independent. Only touch the route
            // of this abandoned run, and leave normal route retirement to successful recovery.
            let remoteStopFailure: string | undefined;
            if (
              routes &&
              !lease.release &&
              (yield* isCurrentAttemptInStatus("starting").pipe(Effect.orElseSucceed(() => false)))
            ) {
              const remoteStop = yield* RemoteBinding.prepareRemoteStopIfOwnedEffect(
                routes,
                threadId,
                (ownerRunId) => ownsAbandonedRoute(ownerRunId) || ownerRunId === undefined,
              );
              if (remoteStop.matchedOwner && !remoteStop.confirmed) {
                remoteStopFailure =
                  remoteStop.detail ?? "Remote runner did not confirm that running jobs stopped.";
                yield* Effect.logWarning(
                  "orchestration-v2.abandoned-turn-remote-stop-unconfirmed",
                  {
                    threadId,
                    runId: abandonedRun.id,
                  },
                );
              }
            }
            if (remoteStopFailure !== undefined) {
              const combinedMessage = joinRecoveryFailures(
                startFailureMessage(recovered.failure),
                remoteStopFailure,
              );
              const combinedCause = new AggregateError(
                [recovered.failure, new Error(remoteStopFailure)],
                combinedMessage,
              );
              if (input.willRetry === true) return yield* Effect.fail(combinedCause);
              yield* settleStartFailure({
                signal: "provider-turn-recovery-failure",
                title: "Provider turn recovery failed",
                error: combinedCause,
                message: combinedMessage,
              });
              return;
            }
            if (input.willRetry === true) return yield* recovered.failure;
            yield* settleStartFailure({
              signal: "provider-turn-recovery-failure",
              title: "Provider turn recovery failed",
              error: recovered.failure,
            });
            return;
          }
        }
        const completedAt = yield* DateTime.now;
        const repairEvents = yield* Effect.forEach(abandonedTurns, ({ turn, run: abandonedRun }) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "provider-turn.updated" as const,
              threadId: projection.thread.id,
              runId: abandonedRun.id,
              nodeId: turn.nodeId,
              providerInstanceId: abandonedRun.providerInstanceId,
              occurredAt: completedAt,
              payload: { ...turn, status: "interrupted" as const, completedAt },
            };
          }),
        );
        const repaired = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: repairEvents,
        });
        if (!repaired.committed) return;
        const repairedTurns = new Map(
          repairEvents.map((event) => [event.payload.id, event.payload]),
        );
        providerTurns = providerTurns.map((turn) => repairedTurns.get(turn.id) ?? turn);
      }
      const effectiveRemoteBinding =
        remote &&
        resolvedPolicy.success.runtimeMode === "full-access" &&
        resolvedPolicy.success.interactionMode !== "plan"
          ? remote
          : remote
            ? { ...remote, access: "read-only" as const }
            : undefined;
      if (!lease.release && routes) {
        yield* Effect.promise(() => routes.loadPersistedState());
      }
      if (
        !lease.release &&
        routes &&
        (abandoned !== undefined ||
          routes.hasUnconfirmedStop(threadId) ||
          routes.hasActiveRoute(threadId) ||
          ((effectiveRemoteBinding === undefined || effectiveRemoteBinding.access !== "write") &&
            routes.hasPendingStop(threadId)))
      ) {
        if (!(yield* isCurrentAttemptInStatus("starting"))) return;
        const remoteStop = yield* RemoteBinding.prepareRemoteStopEffect(routes, threadId);
        if (!remoteStop.confirmed) {
          const recoveryError = new ProviderTurnStartError({
            runId: run.id,
            attemptId: attempt.id,
            rootNodeId: rootNode.id,
            cause: new Error(
              remoteStop.detail ?? "Remote runner did not confirm that running jobs stopped.",
            ),
          });
          if (input.willRetry === true) return yield* recoveryError;
          yield* settleStartFailure({
            signal: "provider-turn-recovery-failure",
            title: "Provider turn recovery failed",
            error: recoveryError,
          });
          return;
        }
        routes.retireConfirmedRoute(threadId);
      }
      // Shares the enclosing start span while deduplicating thread/project reconciliation checks.
      const reconcileOrFail = Effect.fnUntraced(function* (
        reconcile: Effect.Effect<{ readonly confirmed: boolean; readonly detail?: string }>,
      ) {
        if (!(yield* isCurrentAttemptInStatus("starting"))) return false;
        const res = yield* reconcile;
        if (res.confirmed) return true;
        const recoveryError = new ProviderTurnStartError({
          runId: run.id,
          attemptId: attempt.id,
          rootNodeId: rootNode.id,
          cause: new Error(res.detail ?? "Remote workspace still has unsettled remote work."),
        });
        if (input.willRetry === true) return yield* recoveryError;
        yield* settleStartFailure({
          signal: "provider-turn-recovery-failure",
          title: "Provider turn recovery failed",
          error: recoveryError,
        });
        return false;
      });
      if (
        !lease.release &&
        routes &&
        routes.needsReconcile(threadId) &&
        !(yield* reconcileOrFail(RemoteBinding.reconcileRemoteThreadEffect(routes, threadId)))
      ) {
        return;
      }
      if (
        !lease.release &&
        routes &&
        effectiveRemoteBinding?.access === "write" &&
        routes.hasUnreconciledWriter(effectiveRemoteBinding.remoteProject, threadId) &&
        !(yield* reconcileOrFail(
          RemoteBinding.reconcileRemoteProjectEffect(routes, effectiveRemoteBinding.remoteProject),
        ))
      ) {
        return;
      }
      // Retirement releases the writer but keeps the owner's confirmation until the next bind.
      const persistedStop = projection.thread.remoteStopStatus;
      const persistedStopRunId = persistedStop?.runId;
      if (
        !lease.release &&
        routes &&
        persistedStop?.state !== "remote_terminal_confirmed" &&
        persistedStopRunId != null &&
        routes.hasConfirmedStop(threadId, (owner) => owner === persistedStopRunId)
      ) {
        yield* Effect.gen(function* () {
          const confirmedAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "thread.remote-stop-updated",
                threadId,
                runId: persistedStopRunId,
                occurredAt: confirmedAt,
                payload: {
                  state: "remote_terminal_confirmed",
                  needsAttention: false,
                  runId: persistedStopRunId,
                  writerLockHolderThreadId: routes.getWriterLockHolder(threadId),
                  detail: null,
                  updatedAt: DateTime.formatIso(confirmedAt),
                },
              },
            ],
          });
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.fail(
                new RemoteWorkspaceStopError({
                  threadId,
                  reason: "persistence",
                  cause: Cause.squash(cause),
                }),
              ),
          ),
        );
      }
      if (effectiveRemoteBinding && routes && cwd && !lease.release) {
        const policy = resolvedPolicy.success;
        if (policy.cwd !== cwd || policy.workspace?.extraRoots.length) return yield* failRemote();
        const runCleanupPromise = Effect.runPromiseWith(yield* Effect.context<never>());
        let activeRemoteBinding = effectiveRemoteBinding;
        let managedWorktreeProjectId: string | undefined;
        let managedWorktreeRemotePath: string | undefined;
        let cleanupUnboundWorktree: (() => Promise<void>) | undefined;
        const onManagedWorktreeCleanup = async (wtProjId: string) => {
          await runCleanupPromise(
            inWorkspace(
              RemoteGitAdapter.removeRemoteManagedWorktreeIfRemote({
                cwd,
                worktreeProjectId: wtProjId,
              }),
            ),
          );
        };
        if (wantsRemoteWorktree) {
          const preparedWt = yield* inWorkspace(
            RemoteGitAdapter.prepareRemoteManagedWorktreeIfRemote({
              cwd,
              ...(projection.thread.branch ? { baseRef: projection.thread.branch } : {}),
            }),
          ).pipe(Effect.result);
          if (preparedWt._tag === "Failure" || preparedWt.success === null) {
            routes.markRemote(threadId);
            const detail =
              preparedWt._tag === "Failure"
                ? preparedWt.failure.detail
                : RemoteBinding.REMOTE_MANAGED_WORKTREES_UNSUPPORTED_MESSAGE;
            return yield* settleStartFailure({
              signal: "remote-unavailable",
              title: "Remote workspace unavailable",
              error: new Error(detail),
              message: detail,
            });
          }
          managedWorktreeProjectId = preparedWt.success.remoteProjectId;
          managedWorktreeRemotePath = preparedWt.success.path ?? undefined;
          // Persist cleanup obligation immediately after prepare succeeds so bind failures or restarts still clean up.
          cleanupUnboundWorktree = routes.registerPendingWorktreeCleanup(
            threadId,
            effectiveRemoteBinding,
            managedWorktreeProjectId,
            {
              projectId,
              cwd,
              worktreeRemotePath: managedWorktreeRemotePath,
              onWorktreeCleanup: onManagedWorktreeCleanup,
            },
          );
          activeRemoteBinding = {
            ...effectiveRemoteBinding,
            remoteProject: managedWorktreeProjectId,
          };
        }
        const prepared = yield* inWorkspace(
          RemoteBinding.prepareRemote(activeRemoteBinding, cwd, projectId),
        ).pipe(Effect.option);
        if (Option.isNone(prepared)) {
          if (cleanupUnboundWorktree) {
            yield* Effect.promise(() => cleanupUnboundWorktree());
          }
          return yield* failRemote();
        }
        const acquired = yield* Effect.tryPromise({
          try: async (signal) => {
            lease.release = await routes.bindWithQueue(
              threadId,
              activeRemoteBinding,
              prepared.value,
              run.id,
              {
                projectId,
                cwd,
                parentThreadId:
                  parentThread !== null && parentThread.projectId === projectId
                    ? (lineage.parentThreadId ?? undefined)
                    : undefined,
                ...(managedWorktreeProjectId !== undefined
                  ? {
                      isolation: "remote_worktree" as const,
                      managedWorktreesSupported: true,
                      worktreeProjectId: managedWorktreeProjectId,
                      worktreeRemotePath: managedWorktreeRemotePath,
                      onWorktreeCleanup: onManagedWorktreeCleanup,
                    }
                  : {}),
              },
              { signal },
            );
          },
          catch: (cause) => ({
            _tag: "RemoteBindError" as const,
            detail: cause instanceof Error ? cause.message : "Remote workspace busy",
          }),
        }).pipe(Effect.result);
        if (acquired._tag === "Failure") {
          prepared.value.close();
          if (cleanupUnboundWorktree) {
            yield* Effect.promise(() => cleanupUnboundWorktree());
          }
          routes.markRemote(threadId);
          return yield* settleStartFailure({
            signal: "remote-unavailable",
            title: "Remote workspace unavailable",
            error: new Error(acquired.failure.detail),
            message: acquired.failure.detail,
          });
        }
      }
      const currentSettingsForProfile = yield* settings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const projectProfileOverride = readProjectProfileOverride(
        currentSettingsForProfile?.projectSettingsOverrides?.[projectId],
      );
      const fallbackEnvironmentProfile =
        currentSettingsForProfile?.environmentProfile?.profile ?? DEFAULT_ENVIRONMENT_PROFILE;
      const resolvedTargetProfileId = RemoteBinding.resolveBindingProfileId(
        remote,
        projectProfileOverride?.profileId ?? fallbackEnvironmentProfile,
      );
      const resolvedTargetRepositoryIdentity = RemoteBinding.resolveBindingRepositoryIdentity(
        remote,
        projectProfileOverride?.repositoryIdentity ??
          projectRecord?.repositoryIdentity?.canonicalKey,
      );
      let profileConfig: ProviderAdapter.ProviderAdapterV2ProfileConfig | undefined;
      if (profileRoaming !== undefined) {
        const projected = yield* Effect.result(
          profileRoaming.getActiveProjection(undefined, {
            profile: resolvedTargetProfileId,
            projectId,
            repositoryIdentity: resolvedTargetRepositoryIdentity,
          }),
        );
        if (projected._tag === "Failure") {
          yield* Effect.logWarning("orchestration-v2.profile-roaming-projection-failed", {
            threadId,
            cause: projected.failure,
          });
          return yield* settleStartFailure({
            signal: "profile-roaming-unavailable",
            title: "Environment profile unavailable",
            error: projected.failure,
            message: projected.failure.message,
          });
        }
        const projectedConfig = projected.success;
        if (remote) {
          const remoteDriver = RemoteProfileSkills.toRemoteSkillDriver(providerThread.driver);
          let materialized: RemoteProfileSkills.MaterializedRemoteProfileSkills | undefined;
          if (remoteDriver !== undefined && typeof config.stateDir === "string") {
            if (projectedConfig !== undefined && projectedConfig.skills.length > 0) {
              const materializedResult = yield* inWorkspace(
                RemoteProfileSkills.materializeProjectedProfileSkills({
                  stateDir: config.stateDir,
                  driver: remoteDriver,
                  instanceId: run.providerInstanceId,
                  projectId,
                  profileId: projectedConfig.profile,
                  repositoryIdentity: resolvedTargetRepositoryIdentity,
                  profileConfig: projectedConfig,
                }),
              ).pipe(Effect.result);
              if (materializedResult._tag === "Failure") {
                yield* Effect.logWarning(
                  "orchestration-v2.remote-profile-skills-materialization-failed",
                  {
                    threadId,
                    cause: materializedResult.failure,
                  },
                );
                return yield* settleStartFailure({
                  signal: "profile-roaming-unavailable",
                  title: "Environment profile unavailable",
                  error: materializedResult.failure,
                  message: materializedResult.failure.message,
                });
              }
              materialized = materializedResult.success;
            }
          }
          if (projectedConfig !== undefined) {
            if (projectedConfig.mcpServers.length > 0) {
              yield* Effect.logInfo("orchestration-v2.remote-profile-mcp-skipped", {
                threadId,
                projectId,
                profile: projectedConfig.profile,
                skippedMcpServerCount: projectedConfig.mcpServers.length,
                reason: "remote_workspace_host_mcp_not_injected",
              });
            }
            const remoteSkills =
              materialized === undefined
                ? []
                : materialized.skills.map((skill) => ({
                    slug: skill.slug,
                    title: skill.title,
                    description: skill.description,
                    skillPath: skill.skillPath,
                  }));
            const hasPersonalInstructions =
              projectedConfig.personalInstructions !== undefined &&
              projectedConfig.personalInstructions.length > 0;
            if (hasPersonalInstructions || remoteSkills.length > 0) {
              profileConfig = {
                profile: projectedConfig.profile,
                revision: projectedConfig.revision,
                ...(hasPersonalInstructions
                  ? { personalInstructions: projectedConfig.personalInstructions }
                  : {}),
                ...(materialized !== undefined && remoteSkills.length > 0
                  ? { skillsDir: materialized.skillsDir }
                  : {}),
                skills: remoteSkills,
                // Remote A+ workspaces never expose host-local profile MCP templates.
                mcpServers: [],
              };
            }
          }
        } else {
          profileConfig = projectedConfig;
        }
      }
      const resolvedRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = remote
        ? {
            ...resolvedPolicy.success,
            remoteWorkspace: true,
            runtimeMode: "approval-required",
            maxRuntimeMode: "approval-required",
            sandboxPolicy: { type: "readOnly" },
            approvalPolicy: "never",
            ...(profileConfig === undefined ? {} : { profileConfig }),
          }
        : profileConfig === undefined
          ? resolvedPolicy.success
          : {
              ...resolvedPolicy.success,
              profileConfig,
            };
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      const existingSessionProjection = projection.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      const sourceOrdinalWithinScope = yield* findBaselineSourceOrdinal(
        projection.runs,
        run,
        (messageId) =>
          projectionStore
            .getTurnItem({ threadId, itemId: idAllocator.derive.userTurnItem({ messageId }) })
            .pipe(Effect.orElseSucceed(() => null)),
        (checkpointId) =>
          projectionStore
            .getThreadRecords(threadId, ["checkpoints"], { checkpointIds: [checkpointId] })
            .pipe(Effect.orElseSucceed(() => ({ checkpoints: [] }))),
      );
      // Opening a session does not prompt the provider, so the workspace is still unchanged.
      const baseline = remote
        ? Effect.void
        : yield* runExecution.forkBaseline({
            appThread: projection.thread,
            run,
            checkpointScope,
            sourceOrdinalWithinScope,
          });
      const brokenNativeThread = providerThread.status === "error";
      const initialNativeThreadId = brokenNativeThread
        ? undefined
        : providerThread.nativeThreadRef?.nativeId;
      const deliveredHere = (turn: OrchestrationV2ThreadProjection["providerTurns"][number]) =>
        turn.providerThreadId === providerThread.id && isDeliveredProviderTurn(turn);
      const hasDeliveredTurn = projection.providerTurns.some(deliveredHere);
      const importedProviderThreadId =
        initialNativeThreadId == null
          ? undefined
          : idAllocator.derive.providerThread({
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              nativeThreadId: initialNativeThreadId,
            });
      // An imported session whose history was never copied and that ran no turn here: zxcz Code holds
      // nothing to carry into a fresh session, so a reply there would start an unrelated conversation.
      const requireExistingSession =
        importedProviderThreadId !== undefined &&
        providerThread.forkedFrom === null &&
        providerThread.id === importedProviderThreadId &&
        projection.thread.historyOrigin !== "v1_import" &&
        !hasDeliveredTurn;
      // Opened without the broken native id, a session that was not live starts fresh.
      const opensFreshSession =
        brokenNativeThread &&
        providerThread.nativeThreadRef !== null &&
        !(yield* providerSessions.isLive(providerSessionId));
      const sessionResult = yield* Effect.result(
        providerSessions.open({
          threadId: projection.thread.id,
          providerSessionId,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          ...(existingSessionProjection === undefined
            ? {}
            : { resumeFromSession: existingSessionProjection }),
          ...(initialNativeThreadId == null ? {} : { initialNativeThreadId }),
          ...(requireExistingSession ? { requireExistingSession } : {}),
          ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : {
                initialProviderItemIdentityVersion:
                  providerThread.nativeMetadata.itemIdentityVersion,
              }),
        }),
      );
      if (sessionResult._tag === "Failure") {
        const failure = sessionResult.failure;
        const requiresSignIn =
          "cause" in failure &&
          isProviderAdapterOpenSessionError(failure.cause) &&
          failure.cause.requiresSignIn === true;
        if (input.willRetry === true && !requiresSignIn) return yield* failure;
        yield* settleStartFailure({
          signal: "provider-session-open-failure",
          title: "Provider session failed to open",
          error: sessionResult.failure,
        });
        return;
      }
      const session = sessionResult.success;
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      const cutTurn = unsettledStoppedProviderTurn(
        { runs: projection.runs, providerTurns },
        run,
        providerThread,
      );
      if (
        cutTurn !== undefined &&
        session.nativeTurnKept !== undefined &&
        !(yield* (
          session
            .nativeTurnKept({ providerThread, nativeTurnId: cutTurn.nativeTurnId })
            // As when the turn ends: an unknown answer resends the request rather than losing it.
            .pipe(Effect.orElseSucceed(() => false))
        ))
      ) {
        // Settle it as a Stop would: mark the request dropped and take back its inline context, so
        // this turn resends both. Starting again reads the settled state.
        const occurredAt = yield* DateTime.now;
        const allocateEventId = () =>
          idAllocator.allocate.event({ threadId: projection.thread.id });
        // Its attempt starts before it delivers anything, so later inline deliveries are its own,
        // including handoffs carried from an earlier run that they still target.
        const cutStartedAt =
          projection.attempts.find((candidate) => candidate.id === cutTurn.run.activeAttemptId)
            ?.startedAt ?? cutTurn.run.startedAt;
        const settled = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          whileProviderTurnsStopped: [cutTurn.turn.id],
          events: [
            {
              id: yield* allocateEventId(),
              type: "provider-turn.updated" as const,
              threadId: projection.thread.id,
              runId: cutTurn.run.id,
              nodeId: cutTurn.turn.nodeId,
              providerInstanceId: cutTurn.run.providerInstanceId,
              occurredAt,
              payload: { ...cutTurn.turn, promptDropped: true as const },
            },
            ...(yield* Effect.forEach(
              projection.contextHandoffs.filter(
                (handoff) =>
                  handoff.delivery?.status === "inline" &&
                  handoff.delivery.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
                  (handoff.targetRunId === cutTurn.run.id ||
                    (cutStartedAt !== null &&
                      DateTime.isGreaterThanOrEqualTo(handoff.updatedAt, cutStartedAt))),
              ),
              ({ delivery: _delivery, ...handoff }) =>
                Effect.map(allocateEventId(), (id) => ({
                  id,
                  type: "context-handoff.updated" as const,
                  threadId: projection.thread.id,
                  runId: cutTurn.run.id,
                  providerInstanceId: cutTurn.run.providerInstanceId,
                  occurredAt,
                  payload: { ...handoff, updatedAt: occurredAt },
                })),
            )),
          ],
        });
        if (!settled.committed && !(yield* isCurrentAttemptInStatus("starting"))) return;
        // The restarted start captures the same baseline; never let the two write at once.
        yield* baseline;
        return CUT_TURN_SETTLED;
      }
      const loadFromProvider = Effect.fn("ProviderTurnStartService.loadFromProvider")(function* (
        load: Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterV2Error>,
      ) {
        const loaded = yield* Effect.result(load);
        if (loaded._tag === "Success") return loaded.success;
        if (input.willRetry === true && !outcomeUnknown(loaded.failure)) {
          return yield* loaded.failure;
        }
        yield* settleStartFailure({
          signal: "provider-thread-load-failure",
          title: "Provider turn failed to start",
          error: loaded.failure,
        });
        return undefined;
      });
      let effectiveHandoffs = handoffs;
      let resumeFellBack = false;
      const slashCommand = isSlashCommandMessage(providerMessage);
      const goalDriver =
        session.driver === "codex" ||
        session.driver === "claudeAgent" ||
        session.providerSession.capabilities.turns.supportsNativeGoals === true;
      const goalCommand = goalDriver && parseGoalCommand(providerMessage) !== null;
      const followUp = resumeSource ?? run;
      const opensThread =
        followUp.ordinal === 1 &&
        !projection.attempts.some(
          (candidate) => candidate.runId === followUp.id && candidate.reason === "steering_restart",
        );
      const promptMessage = withMessageReferences(providerMessage, session, opensThread);
      // Keep the item ID in the handoff so the next turn knows the retry delivered it.
      const historyWithPromptReference = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
        promptMessage.text === providerMessage.text
          ? items
          : items.map((item) =>
              item.type === "user_message" && item.messageId === providerMessage.id
                ? { ...item, text: promptMessage.text }
                : item,
            );
      const { promptText, promptAttachments, carriedSteerMessageIds } = yield* restartSteerPrompt({
        attempt,
        attempts: projection.attempts,
        providerMessage: promptMessage,
        manualResume,
        session,
      }).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore));
      // Part of the user text, so every way a turn starts carries it, after the user's own words.
      const userText =
        run.outputSchema === undefined || goalCommand || isProviderCommand(providerMessage)
          ? promptText
          : `${promptText}\n\n${outputInstructions(run.outputSchema)}`;
      // The provider turn marks cancellation work delivered; restart continuations use their own text or resume natively.
      const noteContinuation = isRestartNoteContinuation(
        run,
        projection.runs,
        projection.providerTurns,
        projection.attempts,
      );
      let compactionMessageIdSet: ReadonlySet<string> | undefined;
      const compactionMessageIds = () =>
        (compactionMessageIdSet ??= new Set(
          projection.messages.filter(isSlashCommandMessage).map((candidate) => candidate.id),
        ));
      const restartCancelledWork = pendingRestartCancelledBackgroundWork({
        runs: projection.runs,
        providerTurns: projection.providerTurns,
        compactionMessageIds,
        run,
        attempts: projection.attempts,
      });
      // The turn start context omits settled tasks, so read them only after a Stop disposed some.
      // A failed read fails the start: a turn that ran without the note would count as telling it.
      const stoppedRunIds = projection.runs
        .filter(
          (source) => source.providerThreadId === run.providerThreadId && cohortWasStopped(source),
        )
        .map((source) => source.id);
      const stoppedTasks =
        stoppedRunIds.length === 0 || compactionMessageIds().has(run.userMessageId)
          ? []
          : pendingStoppedDelegatedTasks({
              providerThreadId: run.providerThreadId,
              runs: projection.runs,
              providerTurns: projection.providerTurns,
              attempts: projection.attempts,
              compactionMessageIds: compactionMessageIds(),
              subagents: (yield* projectionStore.getThreadRecords(
                projection.thread.id,
                ["subagents"],
                { subagentRunIds: stoppedRunIds },
              )).subagents,
            });
      const restartNote = [
        restartCancelledWork.length === 0
          ? ""
          : restartCancelledBackgroundWorkNote(restartCancelledWork),
        stoppedTasks.length === 0 ? "" : stoppedDelegatedTasksNote(stoppedTasks),
      ]
        .filter((part) => part !== "")
        .join("\n\n");
      const tokenCap = yield* handoffTokenCapConfig.pipe(
        Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
      );
      const handoffContextForThread = (loadedProviderThread: OrchestrationV2ProviderThread) => {
        const measuredContext = latestNativeContextUsage(projection, providerThread);
        const previousSelection =
          measuredContext?.modelSelection ??
          projection.runs.findLast(
            (source) =>
              source.ordinal < run.ordinal &&
              source.startedAt !== null &&
              source.providerThreadId === providerThread.id,
          )?.modelSelection;
        const sameSelection =
          previousSelection === undefined ||
          modelSelectionsEqual(previousSelection, run.modelSelection);
        const sameNativeThread =
          loadedProviderThread.nativeThreadRef?.nativeId ===
          providerThread.nativeThreadRef?.nativeId;
        const threadUsage = loadedProviderThread.contextUsage ?? providerThread.contextUsage;
        const previousUsage = measuredContext
          ? { ...threadUsage, ...measuredContext.usage }
          : threadUsage;
        const reuseTelemetry =
          sameSelection ||
          (previousSelection !== undefined &&
            session.canReuseContextUsage?.(previousSelection, run.modelSelection) === true);
        const knownModelWindow = session.getModelContextWindow?.(
          run.modelSelection,
          resolvedRuntimePolicy.cwd,
        );
        const handoffUsage = contextUsageForHandoff({
          sameNativeThread,
          sameSelection,
          reuseTelemetry,
          previousUsage,
          knownModelWindow,
        });
        const settledHandoffs = projection.contextHandoffs.filter(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status !== "pending",
        );
        const deliveredItemIds = new Set(
          settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
        );
        const coveredItemIds = new Set([
          ...deliveredItemIds,
          ...settledHandoffs.flatMap((handoff) => [
            ...(handoff.history?.omittedItemIds ?? []),
            ...(handoff.delivery?.omittedItemIds ?? []),
          ]),
        ]);
        const deliveredAttemptIds = new Set(
          projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
        );
        const droppedAttemptIds = new Set(
          projection.providerTurns
            .filter((turn) => !isDeliveredProviderTurn(turn))
            .map((turn) => turn.runAttemptId),
        );
        const acceptedAttempts = projection.attempts.filter(
          (source) =>
            source.providerThreadId === providerThread.id && deliveredAttemptIds.has(source.id),
        );
        const nativeInputRunIds = new Set(
          acceptedAttempts
            .filter(
              (source) =>
                source.nativeThreadId !== undefined &&
                source.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId,
            )
            .map((source) => source.runId),
        );
        const legacyInputRunIds = new Set(
          acceptedAttempts
            .filter((source) => source.nativeThreadId === undefined)
            .map((source) => source.runId),
        );
        const legacyRecoveredRunIds = new Set(
          projection.runs
            .filter(
              (source) =>
                source.providerThreadId === providerThread.id &&
                settledHandoffs.some(
                  (handoff) =>
                    handoff.strategy === "full_thread_summary" &&
                    handoff.fromProviderThreadIds.includes(providerThread.id) &&
                    source.ordinal >= handoff.coveredRunOrdinals.from &&
                    source.ordinal <= handoff.coveredRunOrdinals.to,
                ),
            )
            .map((source) => source.id),
        );
        // Row identity survives recovery; only accepted native input and delivered history occupy the new session.
        const nativeContextEstimate = Effect.gen(function* () {
          return sameNativeThread
            ? yield* projectionStore.sumTurnStartHistory(input.threadId, (item) => {
                const acceptedNatively =
                  item.providerThreadId === providerThread.id &&
                  item.runId !== null &&
                  (nativeInputRunIds.has(item.runId) ||
                    (legacyInputRunIds.has(item.runId) &&
                      !coveredItemIds.has(item.id) &&
                      !legacyRecoveredRunIds.has(item.runId)));
                if (item.runId === run.id || (!acceptedNatively && !deliveredItemIds.has(item.id)))
                  return 0;
                const historical = historicalMessage(item);
                const nativeAttachments =
                  item.type === "user_message" && acceptedNatively
                    ? attachmentTokenAllowance(item.attachments)
                    : 0;
                return (
                  (historical === null ? 0 : estimateTextTokens(historical.text)) +
                  nativeAttachments
                );
              })
            : 0;
        });
        const modelContextWindow =
          knownModelWindow ??
          (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
        const budgetProviderThread = {
          ...loadedProviderThread,
          contextUsage: handoffUsage,
        };
        const missedRuns = projection.runs.filter(
          (source) =>
            source.ordinal < run.ordinal &&
            source.providerThreadId === providerThread.id &&
            (source.status === "failed" ||
              source.status === "interrupted" ||
              (source.status === "cancelled" && droppedAttemptIds.has(source.activeAttemptId))) &&
            !deliveredAttemptIds.has(source.activeAttemptId),
        );
        const missedRunIds = new Set(missedRuns.map((source) => source.id));
        return {
          sameNativeThread,
          handoffUsage,
          deliveredItemIds,
          coveredItemIds,
          acceptedAttempts,
          nativeInputRunIds,
          legacyInputRunIds,
          missedRuns,
          missedRunIds,
          modelContextWindow,
          budget: Effect.gen(function* () {
            return handoffBudget({
              tokenCap,
              modelContextWindow,
              userText: restartNote === "" ? userText : `${restartNote}\n\n${userText}`,
              attachments: promptAttachments,
              providerThread: budgetProviderThread,
              nativeContextEstimate:
                budgetProviderThread.contextUsage?.usedTokens === undefined
                  ? yield* nativeContextEstimate
                  : 0,
            });
          }),
        };
      };
      const prepareRetryHandoff = Effect.fn("ProviderTurnStartService.prepareRetryHandoff")(
        function* (context: ReturnType<typeof handoffContextForThread>) {
          const { missedRunIds, coveredItemIds, missedRuns, acceptedAttempts } = context;
          const missedHistory =
            missedRunIds.size === 0
              ? []
              : (yield* projectionStore.getTurnStartHistory(input.threadId, [
                  ...missedRunIds,
                ])).filter((item) => item.runId !== null && missedRunIds.has(item.runId));
          const missedItems = missedHistory.filter(
            (item) => !coveredItemIds.has(item.id) && historicalMessage(item) !== null,
          );
          // The resume fallback summary already covers every earlier run in order. A
          // retry copy after it would rank older missed requests as the newest history.
          const handoffs =
            missedItems.length === 0 || resumeFellBack
              ? []
              : [
                  yield* contextHandoffService.prepareProviderHandoff({
                    threadId: projection.thread.id,
                    targetRunId: run.id,
                    transferId: null,
                    fromProviderThreadIds: [providerThread.id],
                    toProviderThreadId: providerThread.id,
                    fromProviderInstanceId: run.providerInstanceId,
                    toProviderInstanceId: run.providerInstanceId,
                    coveredRunOrdinals: {
                      from: missedRuns[0]!.ordinal,
                      to: missedRuns.at(-1)!.ordinal,
                    },
                    strategy: "delta_since_target_last_seen",
                    items: historyWithPromptReference(missedItems),
                    runs: projection.runs,
                    createdAt: yield* DateTime.now,
                  }),
                ];
          // History delivery (inline or injected) is text only, so missed images ride on prompts
          // until a later run's is accepted. Slash command starts carry none. A missed run's
          // own accepted attempt predates its unsent steering input, so it does not count.
          const runsById = new Map(projection.runs.map((source) => [source.id, source]));
          const messagesById = new Map(projection.messages.map((message) => [message.id, message]));
          let lastPromptOrdinal = 0;
          for (const attempt of acceptedAttempts) {
            if (missedRunIds.has(attempt.runId)) continue;
            const source = runsById.get(attempt.runId);
            if (source === undefined) continue;
            const message = messagesById.get(source.userMessageId);
            if (message !== undefined && isSlashCommandMessage(message)) continue;
            lastPromptOrdinal = Math.max(lastPromptOrdinal, source.ordinal);
          }
          const attachments = missedHistory.flatMap((item) =>
            item.type === "user_message" &&
            item.runId !== null &&
            (runsById.get(item.runId)?.ordinal ?? 0) > lastPromptOrdinal
              ? item.attachments
              : [],
          );
          return { handoffs, attachments };
        },
      );
      const prepareRecoveryHandoff = Effect.fn("ProviderTurnStartService.prepareRecoveryHandoff")(
        function* () {
          const transferId = yield* idAllocator.allocate.contextTransfer({
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            type: "provider_resume_fallback",
          });
          const createdAt = yield* DateTime.now;
          const history = yield* projectionStore.getTurnStartHistory(input.threadId);
          const boundary = contextBoundaryOrdinal({ runs: projection.runs, turnItems: history });
          const from = Math.max(1, boundary);
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: providerThread.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: { from, to: Math.max(from, run.ordinal - 1) },
            strategy: "full_thread_summary",
            runs: projection.runs,
            items: [
              ...(boundary === 0
                ? yield* ContextHandoffService.readInheritedHandoffItems(
                    projectionStore,
                    projection.thread,
                  )
                : []),
              ...historyWithPromptReference(
                history.filter((item) =>
                  item.runId === null
                    ? boundary === 0
                    : projection.runs.some(
                        (source) =>
                          source.id === item.runId &&
                          source.ordinal >= boundary &&
                          source.ordinal < run.ordinal &&
                          source.status !== "rolled_back",
                      ),
                ),
              ),
            ],
            createdAt,
          });
          return { handoff, transferId, createdAt };
        },
      );
      const recoveryHandoff = yield* Effect.cached(prepareRecoveryHandoff());
      const withRecoveryHandoff = (handoff: OrchestrationV2ContextHandoff) => {
        // Delivery ranks later handoffs as newer history. Pending handoffs from
        // earlier runs predate this summary; handoffs for this run (provider-switch
        // delta, merge-back) are newer and must stay last.
        return [
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId !== run.id),
          handoff,
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId === run.id),
        ];
      };
      let resumedRetryHandoff: Effect.Success<ReturnType<typeof prepareRetryHandoff>> | undefined;
      let resumedHandoffContext: ReturnType<typeof handoffContextForThread> | undefined;
      let portableForkFallback: OrchestrationV2ContextHandoff | undefined;
      let recoveryTurnItem: OrchestrationV2TurnItem | undefined;
      const loadedProviderThread = yield* Effect.gen(function* () {
        if (nativeForkTransfer !== undefined) {
          let sourceProjection = yield* projectionStore.getThreadRecords(
            nativeForkTransfer.sourceThreadId,
            ["runs", "providerThreads", "attempts", "providerTurns"],
          );
          const sourceRun = sourceProjection.runs.find(
            (candidate) => candidate.id === nativeForkTransfer.sourcePoint.runId,
          );
          const sourceProviderThread = sourceProjection.providerThreads.find(
            (candidate) => candidate.id === sourceRun?.providerThreadId,
          );
          const sourceAttempt = sourceProjection.attempts.find(
            (candidate) => candidate.id === sourceRun?.activeAttemptId,
          );
          const sourceProviderTurn =
            latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceAttempt?.id) ??
            sourceProjection.providerTurns.find(
              (candidate) => candidate.id === sourceAttempt?.providerTurnId,
            );
          if (sourceRun === undefined || sourceProviderThread === undefined) {
            return yield* new ProviderTurnStartError({
              runId,
              cause: `Native fork transfer ${nativeForkTransfer.id} has no source provider execution.`,
            });
          }
          // The source may have started a turn after dispatch planned this fork.
          const sourceBusy = sourceProjection.runs.some(
            (candidate) => candidate.ordinal > sourceRun.ordinal && isActiveRun(candidate),
          );
          let nativeForkFailure: string | undefined;
          if (
            (sourceRun.status === "completed" || sourceRun.status === "waiting") &&
            (!sourceBusy ||
              canForkBusySourceNatively(
                session.providerSession.capabilities,
                sourceProviderTurn?.nativeTurnRef != null,
              ))
          ) {
            // Rolled-back turns are no longer in the source conversation, so they cannot bound a fork.
            const rolledBackAttemptIds = new Set(
              sourceProjection.attempts
                .filter((attempt) =>
                  sourceProjection.runs.some(
                    (candidate) =>
                      candidate.id === attempt.runId && candidate.status === "rolled_back",
                  ),
                )
                .map((attempt) => attempt.id),
            );
            const forked = yield* Effect.result(
              session.forkThread({
                sourceProviderThread,
                sourceProviderTurns: sourceProjection.providerTurns.filter(
                  (turn) =>
                    turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId),
                ),
                targetThreadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                ...(sourceProviderTurn === undefined
                  ? {}
                  : { providerTurnId: sourceProviderTurn.id }),
              }),
            );
            if (forked._tag === "Success") return forked.success;
            if (input.willRetry === true) return yield* forked.failure;
            if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
            // Retries are spent (e.g. the source's native session is gone): start fresh with portable history.
            yield* Effect.logWarning("Starting a native fork in a fresh native session", {
              driver: session.driver,
              providerThreadId: providerThread.id,
              sourceProviderThreadId: sourceProviderThread.id,
              runId,
              errorTag: forked.failure._tag,
            });
            nativeForkFailure = makeProviderFailure({
              cause: forked.failure,
              message: startFailureMessage(forked.failure),
              class: "provider_error",
            }).message;
            sourceProjection = {
              ...sourceProjection,
              ...(yield* projectionStore.getThreadRecords(nativeForkTransfer.sourceThreadId, [
                "runs",
                "attempts",
              ])),
            };
          }
          const nativeForkFailed = nativeForkFailure !== undefined;
          const sourceItems = yield* ContextHandoffService.readForkHistoryItems(
            projectionStore,
            sourceProjection,
            sourceRun,
            projection.thread,
          );
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId: nativeForkTransfer.id,
            fromProviderThreadIds: [sourceProviderThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: sourceRun.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: ContextHandoffService.visibleDeltaRunOrdinals(
              sourceProjection,
              sourceItems,
            ),
            strategy: "full_thread_summary",
            items: sourceItems,
            runs: sourceProjection.runs,
            createdAt,
          });
          const loaded = yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: nativeForkFailed
                ? { ...providerThread, nativeThreadRef: null, forkedFrom: null }
                : { ...providerThread, forkedFrom: null },
              // The failed fork may have left the adapter's session half-switched.
              ...(nativeForkFailed ? { forceNewNativeThread: true } : {}),
            }),
          );
          if (loaded === undefined) return undefined;
          portableForkFallback = handoff;
          effectiveHandoffs = [handoff, ...effectiveHandoffs];
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-handoff.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: handoff,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  status: "resolved_portable",
                  resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                  error: null,
                  updatedAt: createdAt,
                },
              },
              ...(nativeForkFailure === undefined
                ? []
                : [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                      type: "turn-item.updated" as const,
                      threadId: projection.thread.id,
                      runId: run.id,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: createdAt,
                      payload: {
                        id: idAllocator.derive.runSignalTurnItem({
                          runId,
                          signal: "native-fork-fallback",
                        }),
                        threadId: projection.thread.id,
                        runId,
                        nodeId: rootNode.id,
                        providerThreadId: providerThread.id,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal:
                          Math.max(
                            0,
                            ...projection.turnItems
                              .filter((item) => item.runId === runId)
                              .map((item) => item.ordinal),
                          ) + 1,
                        status: "completed" as const,
                        title: "Native fork failed",
                        startedAt: createdAt,
                        completedAt: createdAt,
                        updatedAt: createdAt,
                        type: "system_notice" as const,
                        message: `Could not fork the source conversation natively (${nativeForkFailure}). Started a fresh session with its history.`,
                      },
                    },
                  ]),
            ],
          });
          return loaded;
        }
        if (providerThread.nativeThreadRef === null) {
          // Pass the stored provider row for adoption; adapter-minted duplicates make activeProviderThreadId flap.
          return yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: providerThread,
            }),
          );
        }
        const uncertainDelivery = projection.contextHandoffs.some(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status === "pending",
        );
        const rejectedHistory = yield* Effect.gen(function* () {
          if (session.driver !== "codex") return false;
          const acceptedAttemptIds = new Set(
            projection.providerTurns
              .filter(isDeliveredProviderTurn)
              .map((turn) => turn.runAttemptId),
          );
          const previous = projection.runs.findLast(
            (source) =>
              source.providerThreadId === providerThread.id &&
              source.ordinal < run.ordinal &&
              source.activeAttemptId !== null &&
              acceptedAttemptIds.has(source.activeAttemptId),
          );
          if (
            previous === undefined ||
            (previous.status !== "failed" &&
              previous.status !== "interrupted" &&
              previous.status !== "cancelled")
          )
            return false;
          const previousAttempt = projection.attempts.find(
            (source) => source.id === previous.activeAttemptId,
          );
          if (previousAttempt === undefined) return false;
          if (previousAttempt.nativeThreadId !== undefined) {
            if (previousAttempt.nativeThreadId !== providerThread.nativeThreadRef?.nativeId)
              return false;
          } else if (
            projection.contextHandoffs.some(
              (handoff) =>
                handoff.toProviderThreadId === providerThread.id &&
                handoff.strategy === "full_thread_summary" &&
                handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
                handoff.coveredRunOrdinals.to >= previous.ordinal,
            )
          )
            return false;
          // Do not recover an audio-rejected session through an automated follow-up or replay.
          const newUserPrompt =
            message.createdBy === "user" &&
            (message.creationSource === "web" || message.creationSource === "mobile") &&
            message.scheduledTaskId === undefined &&
            attempt.reason === "initial" &&
            !manualResume &&
            run.restartContinuationOfRunId === undefined &&
            run.usageLimitContinuationOfRunId === undefined &&
            run.quotaFailoverOfRunId === undefined &&
            run.workflowOwner === undefined &&
            run.delegatedTaskId === undefined;
          // The native resume RPC can succeed while persisted input still rejects every turn.
          return (yield* projectionStore.getTurnStartHistory(input.threadId, [previous.id])).some(
            (item) =>
              item.type === "error" &&
              item.nodeId === previous.rootNodeId &&
              (item.failure.code === "invalid_encrypted_content" ||
                classifyCodexManagedError(item.failure.message)?.code ===
                  "invalid_encrypted_content" ||
                (newUserPrompt && isCodexRejectedAudioInput(item.failure))),
          );
        });
        // A fresh session would orphan background work still running on the native thread.
        const hasPendingWork = (thread: OrchestrationV2ProviderThread) =>
          session.hasPendingBackgroundWorkForThread?.(thread, { includeSubagents: true }) ??
          session.hasPendingBackgroundWork ??
          Effect.succeed(false);
        const failForPendingWork = loadFromProvider(
          Effect.fail(
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: session.driver,
              threadId: projection.thread.id,
              providerThreadId: providerThread.id,
              runId,
              cause: new ContextHandoffBackgroundWorkError(),
            }),
          ),
        );
        if (rejectedHistory && (yield* hasPendingWork(providerThread))) {
          return yield* failForPendingWork;
        }
        // A provider that cannot truncate rolls back into a fresh native session holding none of the kept turns.
        const nativeSessionLacksKeptTurns =
          !session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
          nativeSessionMissesKeptTurns(projection, providerThread, run);
        // Dispatch prepares no import handoff for a session import: its history is in the native session.
        const importedNativeSession =
          projection.thread.historyOrigin === "v1_import" &&
          !hasDeliveredTurn &&
          !projection.contextHandoffs.some(
            (handoff) =>
              handoff.toProviderThreadId === providerThread.id &&
              handoff.strategy === "manual_context",
          );
        const resumed = yield* Effect.result(
          uncertainDelivery || nativeSessionLacksKeptTurns || rejectedHistory
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId,
                  cause: uncertainDelivery
                    ? "Uncertain native history injection"
                    : nativeSessionLacksKeptTurns
                      ? "Native session holds none of the kept conversation"
                      : "Rejected native history",
                }),
              )
            : session.resumeThread({
                providerThread,
                threadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                importedNativeSession,
              }),
        );
        if (resumed._tag === "Success") {
          const context = handoffContextForThread(resumed.success);
          context.budget = yield* Effect.cached(context.budget);
          resumedHandoffContext = context;
          resumedRetryHandoff = yield* prepareRetryHandoff(context);
          const fits = yield* deliverContextHandoffs({
            handoffs: [...handoffs, ...resumedRetryHandoff.handoffs],
            providerThread: { ...resumed.success, id: providerThread.id },
            budget: context.budget,
            deferInline: slashCommand,
            alreadyDeliveredItemIds: context.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (fits) return resumed.success;
          const freshThread = { ...resumed.success, nativeThreadRef: null };
          const freshContext = handoffContextForThread(freshThread);
          const { handoff } = yield* recoveryHandoff;
          const fitsFresh = yield* deliverContextHandoffs({
            handoffs: withRecoveryHandoff(handoff),
            providerThread: freshThread,
            budget: freshContext.budget,
            alreadyDeliveredItemIds: freshContext.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (!fitsFresh) return resumed.success;
          if (yield* hasPendingWork(resumed.success)) return yield* failForPendingWork;
        }
        resumedHandoffContext = undefined;
        resumedRetryHandoff = undefined;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
        // Another client is still writing to the native thread, the provider may have resumed it
        // without answering, or it is an import with nothing to carry over. A fresh session would
        // split the conversation.
        if (
          resumed._tag === "Failure" &&
          (resumed.failure._tag === "ProviderAdapterThreadInUseError" ||
            requireExistingSession ||
            outcomeUnknown(resumed.failure))
        ) {
          return yield* loadFromProvider(Effect.fail(resumed.failure));
        }

        yield* Effect.logWarning("Recovering provider context in a fresh native session", {
          driver: session.driver,
          providerThreadId: providerThread.id,
          runId,
          reason: uncertainDelivery
            ? "uncertain_history_delivery"
            : nativeSessionLacksKeptTurns
              ? "native_session_lacks_kept_turns"
              : rejectedHistory
                ? "rejected_native_history"
                : resumed._tag === "Success"
                  ? "handoff_budget_exhausted"
                  : "resume_failed",
          errorTag: resumed._tag === "Failure" ? resumed.failure._tag : "ContextHandoffBudgetError",
        });
        const replacement = yield* loadFromProvider(
          session.ensureThread({
            threadId: projection.thread.id,
            title: projection.thread.title,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
            providerSessionId,
            // Clear the native ref to force a fresh session while preserving row identity.
            existingProviderThread: { ...providerThread, nativeThreadRef: null },
            // A fresh session that never loaded the broken history needs no replacement.
            ...(opensFreshSession && resumed._tag === "Failure"
              ? {}
              : { forceNewNativeThread: true }),
          }),
        );
        if (replacement === undefined) return undefined;
        if (
          replacement.nativeThreadRef?.nativeId != null &&
          replacement.nativeThreadRef.driver === providerThread.nativeThreadRef?.driver &&
          replacement.nativeThreadRef.nativeId === providerThread.nativeThreadRef.nativeId
        ) {
          // Never retried. Forget the load first, or the next turn would skip resume and start on
          // the reused session without this error or the recovery handoff.
          yield* providerSessions.forgetLoadedProviderThread({
            providerSessionId: session.providerSessionId,
            threadId: projection.thread.id,
            providerThread: replacement,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
          });
          yield* settleStartFailure({
            signal: "provider-thread-load-failure",
            title: "Provider turn failed to start",
            error: new ProviderAdapter.ProviderAdapterProtocolError({
              driver: session.driver,
              detail:
                "the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session",
            }),
          });
          return undefined;
        }
        const { handoff, transferId, createdAt } = yield* recoveryHandoff;
        const previousRun = projection.runs.findLast(
          (candidate) =>
            candidate.providerThreadId === providerThread.id &&
            candidate.ordinal < run.ordinal &&
            candidate.startedAt !== null,
        );
        // Stable per run so a retried start reuses the reserved run-start position.
        const handoffTurnItemId = idAllocator.derive.runSignalTurnItem({
          runId,
          signal: "resume-fallback-handoff",
        });
        const handoffTurnItem: OrchestrationV2TurnItem = {
          id: handoffTurnItemId,
          threadId: projection.thread.id,
          runId,
          nodeId: rootNode.id,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          // The summary is delivered ahead of this run's own handoffs and message.
          ordinal: yield* turnItemPositions.allocate({
            threadId: projection.thread.id,
            turnItemId: handoffTurnItemId,
            runId,
            runOrdinal: run.ordinal,
            placement: "run_start",
          }),
          status: "completed",
          title: "Recovered context",
          startedAt: createdAt,
          completedAt: createdAt,
          updatedAt: createdAt,
          type: "handoff",
          contextHandoffId: handoff.id,
          fromProviderThreadIds: handoff.fromProviderThreadIds,
          toProviderThreadId: handoff.toProviderThreadId,
          fromProviderInstanceIds: [providerThread.providerInstanceId],
          toProviderInstanceId: run.providerInstanceId,
          fromModelSelections: previousRun === undefined ? [] : [previousRun.modelSelection],
          toModel: run.modelSelection.model,
          strategy: handoff.strategy,
          summary: handoff.summaryText,
        };
        const replacementWrite = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: createdAt,
              payload: handoff,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "context-transfer.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: createdAt,
              payload: {
                id: transferId,
                type: "provider_handoff",
                sourceThreadId: projection.thread.id,
                targetThreadId: projection.thread.id,
                sourcePoint: { threadId: projection.thread.id },
                basePoint: null,
                sourceProviderInstanceId: providerThread.providerInstanceId,
                targetProviderInstanceId: run.providerInstanceId,
                targetRunId: run.id,
                status: "resolved_portable",
                resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                createdBy: "system",
                error: null,
                createdAt,
                updatedAt: createdAt,
                consumedAt: null,
              },
            },
          ],
        });
        if (!replacementWrite.committed) return undefined;
        effectiveHandoffs = withRecoveryHandoff(handoff);
        resumeFellBack = true;
        recoveryTurnItem = handoffTurnItem;
        return replacement;
      });
      if (loadedProviderThread === undefined) return;
      if (!(yield* isCurrentAttemptInStatus("starting"))) {
        return;
      }
      const now = yield* DateTime.now;
      const handoffContext = resumedHandoffContext ?? handoffContextForThread(loadedProviderThread);
      const {
        sameNativeThread,
        handoffUsage,
        deliveredItemIds,
        acceptedAttempts,
        nativeInputRunIds,
        legacyInputRunIds,
        budget,
      } = handoffContext;
      const retryHandoff = resumedRetryHandoff ?? (yield* prepareRetryHandoff(handoffContext));
      const carriesPendingContext =
        effectiveHandoffs.length > 0 ||
        retryHandoff.handoffs.length > 0 ||
        retryHandoff.attachments.length > 0 ||
        sideChatHandoff !== undefined ||
        restartNote !== "" ||
        noteContinuation;
      const resume = manualResume && unsentResumeMessage === undefined;
      if (resume && session.resumeTurn === undefined && !carriesPendingContext) {
        yield* settleStartFailure({
          signal: "resume-unsupported",
          title: "Native resume is unavailable",
          error: new ProviderAdapter.ProviderResumeUnsupportedError({
            driver: session.driver,
            providerThreadId: providerThread.id,
          }),
        });
        return;
      }
      const runningProviderThread: OrchestrationV2ProviderThread = {
        ...loadedProviderThread,
        contextUsage: handoffUsage,
        id: providerThread.id,
        driver: session.driver,
        providerInstanceId: run.providerInstanceId,
        providerSessionId,
        appThreadId: projection.thread.id,
        ownerNodeId: providerThread.ownerNodeId,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds:
          portableForkFallback === undefined
            ? providerThread.handoffIds
            : [...providerThread.handoffIds, portableForkFallback.id],
        forkedFrom: portableForkFallback === undefined ? providerThread.forkedFrom : null,
        status: "active",
        createdAt: providerThread.createdAt,
        updatedAt: now,
      };
      const runningRun: OrchestrationV2Run = {
        ...run,
        status: "running",
        startedAt: run.startedAt ?? now,
      };
      const resourceBudget = yield* agentScope.resourceBudget;
      const turnRuntimePolicy =
        resourceBudget === undefined
          ? resolvedRuntimePolicy
          : { ...resolvedRuntimePolicy, resourceBudget };
      const runningAttempt: OrchestrationV2RunAttempt = {
        ...attempt,
        ...(runningProviderThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
        status: "running",
        startedAt: now,
        startedModes: {
          runtimeMode: turnRuntimePolicy.runtimeMode,
          interactionMode: turnRuntimePolicy.interactionMode,
        },
      };
      const runningRootNode: OrchestrationV2ExecutionNode = {
        ...rootNode,
        status: "running",
        startedAt: now,
      };
      const events: Array<OrchestrationV2DomainEvent> = [
        {
          id: yield* idAllocator.allocate.event({
            threadId: projection.thread.id,
            providerSessionId,
          }),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: session.providerSession,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningProviderThread,
        },
        ...(nativeForkTransfer === undefined ||
        portableForkFallback !== undefined ||
        runningProviderThread.nativeThreadRef === null
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                driver: session.driver,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  targetRunId: run.id,
                  status: "consumed" as const,
                  resolution: {
                    strategy: "native_fork" as const,
                    providerThreadRef: runningProviderThread.nativeThreadRef,
                  },
                  error: null,
                  updatedAt: now,
                  consumedAt: now,
                },
              },
            ]),
        // Shown only once the replacement session commits with the running transition.
        ...(recoveryTurnItem === undefined
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "turn-item.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: recoveryTurnItem,
              },
            ]),
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRun,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run-attempt.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningAttempt,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "node.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRootNode,
        },
      ];
      const runningWrite = yield* eventSink.writeIfRunCurrent({
        threadId: projection.thread.id,
        runId: run.id,
        activeAttemptId: attempt.id,
        expectedStatus: "starting",
        events,
      });
      if (!runningWrite.committed) {
        return;
      }
      let turnUserText = userText;
      let lastDelegatedMessageText = providerMessage.text;
      let lastDelegatedTaskIds = providerMessage.delegatedCompletion?.taskIds;
      const sameDelegatedTaskIds = (
        left: ReadonlyArray<string> | undefined,
        right: ReadonlyArray<string> | undefined,
      ) =>
        left === right ||
        (left !== undefined &&
          right !== undefined &&
          left.length === right.length &&
          left.every((taskId, index) => taskId === right[index]));
      const applyDelegatedCompletionMessage = (
        currentMessage: typeof providerMessage | undefined,
      ) => {
        if (
          currentMessage === undefined ||
          (currentMessage.text === lastDelegatedMessageText &&
            sameDelegatedTaskIds(currentMessage.delegatedCompletion?.taskIds, lastDelegatedTaskIds))
        ) {
          return turnUserText;
        }
        lastDelegatedMessageText = currentMessage.text;
        lastDelegatedTaskIds = currentMessage.delegatedCompletion?.taskIds;
        const referencedMessage = withMessageReferences(currentMessage, session, opensThread);
        const refreshedMessageText = withMessageSenderNote(
          referencedMessage,
          projectComposerContextForProvider({
            text: referencedMessage.text,
            records: referencedMessage.context?.records ?? [],
          }),
        );
        turnUserText =
          run.outputSchema === undefined || goalCommand || isProviderCommand(referencedMessage)
            ? refreshedMessageText
            : `${refreshedMessageText}\n\n${outputInstructions(run.outputSchema)}`;
        return turnUserText;
      };
      const refreshDelegatedCompletionUserText = Effect.gen(function* () {
        if (providerMessage.delegatedCompletion === undefined) {
          return turnUserText;
        }
        const currentMessage = yield* projectionStore
          .getRunMessage(projection.thread.id, run.id)
          .pipe(Effect.orElseSucceed(() => undefined));
        return applyDelegatedCompletionMessage(currentMessage);
      });
      yield* refreshDelegatedCompletionUserText;
      const resolveActiveDelegatedCompletionUserText = Effect.gen(function* () {
        for (let readAttempt = 0; readAttempt < 3; readAttempt += 1) {
          if (
            !(yield* isCurrentAttemptInStatus("running").pipe(Effect.orElseSucceed(() => false)))
          ) {
            return null;
          }
          if (
            yield* runControls
              .hasUnpairedRunInterruptRequest()
              .pipe(Effect.orElseSucceed(() => false))
          ) {
            return null;
          }
          const delegated = providerMessage.delegatedCompletion;
          if (delegated === undefined) {
            return applyDelegatedCompletionMessage(undefined);
          }
          const currentMessageOption = yield* projectionStore
            .getRunMessage(projection.thread.id, run.id)
            .pipe(Effect.option);
          if (Option.isNone(currentMessageOption) || currentMessageOption.value === undefined) {
            continue;
          }
          const currentMessage = currentMessageOption.value;
          const parentRunOption = yield* projectionStore
            .getRun(projection.thread.id, delegated.parentRunId)
            .pipe(Effect.option);
          if (Option.isNone(parentRunOption) || parentRunOption.value === undefined) {
            continue;
          }
          const cohort = parentRunOption.value.delegatedCompletion;
          if (
            cohort === undefined ||
            cohort.delivery == null ||
            cohort.delivery.messageId !== providerMessage.id ||
            cohort.delivery.taskIds.length === 0
          ) {
            return null;
          }
          const expectedTaskIds = cohort.delivery.taskIds;
          const messageTaskIds = currentMessage.delegatedCompletion?.taskIds;
          if (
            messageTaskIds === undefined ||
            expectedTaskIds.length !== messageTaskIds.length ||
            expectedTaskIds.some((taskId, index) => messageTaskIds[index] !== taskId)
          ) {
            continue;
          }
          return applyDelegatedCompletionMessage(currentMessage);
        }
        return null;
      });
      let abortedBeforeStart = false;
      let adapterSawDisposedWake = false;
      const resolveDelegatedMessageTextForAdapter = resolveActiveDelegatedCompletionUserText.pipe(
        Effect.tap((latest) =>
          latest === null
            ? Effect.sync(() => {
                adapterSawDisposedWake = true;
              })
            : Effect.void,
        ),
      );
      const abortUnstartedDelegatedWake = Effect.gen(function* () {
        if (!(yield* isCurrentAttemptInStatus("running"))) {
          abortedBeforeStart = true;
          return;
        }
        const abortedAt = yield* DateTime.now;
        const written = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "running",
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "run-attempt.updated",
              threadId: projection.thread.id,
              runId: run.id,
              nodeId: rootNode.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: abortedAt,
              payload: {
                ...runningAttempt,
                status: "interrupted",
                completedAt: abortedAt,
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "node.updated",
              threadId: projection.thread.id,
              runId: run.id,
              nodeId: rootNode.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: abortedAt,
              payload: {
                ...runningRootNode,
                status: "interrupted",
                completedAt: abortedAt,
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "run.updated",
              threadId: projection.thread.id,
              runId: run.id,
              nodeId: rootNode.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: abortedAt,
              payload: {
                ...runningRun,
                status: "interrupted",
                completedAt: abortedAt,
              },
            },
          ],
        });
        abortedBeforeStart = true;
        if (written.committed) {
          yield* turnAnalytics
            .runSettled({
              runId: run.id,
              status: "interrupted",
              completedAt: abortedAt,
              childrenRunning: false,
            })
            .pipe(Effect.ignore);
        }
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (failedUnstartedWakeAttempts.size >= 4_096) {
              const oldest = failedUnstartedWakeAttempts.values().next().value;
              if (oldest !== undefined) failedUnstartedWakeAttempts.delete(oldest);
            }
            failedUnstartedWakeAttempts.add(attempt.id);
            onAbortWriteFailed();
          }),
        ),
      );
      // Delegated (app_owned) children run their own runs; routing them here ingests their items twice.
      const routableSubagents = projection.subagents.filter(
        (subagent) =>
          subagent.origin === "provider_native" &&
          RunExecutionService.canRouteRelatedSubagent(subagent.status),
      );
      const persistHandoff = Effect.fn("ProviderTurnStartService.persist")(function* (
        handoff: OrchestrationV2ContextHandoff,
        firstWrite = false,
      ) {
        const updatedAt = yield* DateTime.now;
        const { history: _history, ...record } = handoff;
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({
                threadId: projection.thread.id,
              }),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: updatedAt,
              payload: firstWrite
                ? { ...handoff, updatedAt }
                : { ...record, summaryText: "", bodyOmitted: true, updatedAt },
            },
          ],
        });
      });
      let inlineDeliveredHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff> = [];
      let promptDroppedOnTerminal = false;
      const memoryRun = {
        threadId,
        runId,
        attemptId: attempt.id,
        projectId: projection.thread.projectId,
      };
      const recallEligible =
        !remote &&
        privateThread &&
        privateMemory !== undefined &&
        memoryBank !== undefined &&
        (handoffContext.modelContextWindow !== undefined ||
          handoffUsage?.maxTokens !== undefined) &&
        !manualResume &&
        !resume &&
        !slashCommand &&
        !goalCommand &&
        !compactCommand &&
        !isProviderCommand(providerMessage) &&
        !noteContinuation &&
        attempt.reason !== "steering_restart" &&
        run.freshContext !== true &&
        run.restartContinuationOfRunId === undefined &&
        providerMessage.role === "user" &&
        providerMessage.createdBy === "user" &&
        (yield* privateMemory.hasRunGrant(runId).pipe(Effect.orElseSucceed(() => false)));
      const inlineDeliveryLock = yield* Semaphore.make(1);
      const retryHandoffIds = new Set(retryHandoff.handoffs.map((handoff) => handoff.id));
      const startWithHandoffs = Effect.fn("ProviderTurnStartService.startWithHandoffs")(
        function* (turnInput: Parameters<typeof session.startTurn>[0], compact = false) {
          // Delivery is what first stores a retry handoff; every other one is already stored.
          const unstoredHandoffIds = new Set(retryHandoffIds);
          const delivery = yield* deliverContextHandoffs({
            handoffs: [...effectiveHandoffs, ...retryHandoff.handoffs],
            deferInline: compact || slashCommand,
            providerThread: runningProviderThread,
            budget,
            alreadyDeliveredItemIds: deliveredItemIds,
            ...(session.injectHistory === undefined
              ? {}
              : {
                  inject: (history: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
                    session.injectHistory!({
                      providerThread: runningProviderThread,
                      ...history,
                    }),
                }),
            persist: (handoff) =>
              persistHandoff(handoff, unstoredHandoffIds.has(handoff.id)).pipe(
                Effect.tap(() => Effect.sync(() => unstoredHandoffIds.delete(handoff.id))),
              ),
          });
          const admitted = yield* canStartOwnedRun(run, projection.thread).pipe(
            Effect.orElseSucceed(() => false),
          );
          if (!admitted) {
            yield* delivery.unsent.pipe(Effect.ignore);
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: session.driver,
              threadId: run.threadId,
              providerThreadId: providerThread.id,
              runId: run.id,
              cause: "This automatic turn is no longer current.",
            });
          }
          if (!(yield* isCurrentAttemptInStatus("running"))) return;
          const start = compact ? session.compactThread! : session.startTurn;
          // Like history, the side chat context waits for a turn that sends a prompt.
          const sideChatContext =
            sideChatHandoff === undefined || compact || slashCommand
              ? ""
              : sideChatHandoff.summaryText;
          // Record inline handoffs before startTurn so an immediate dropped terminal can restore them.
          inlineDeliveredHandoffs = [
            ...delivery.inlineHandoffs.map((handoff) =>
              retryHandoffIds.has(handoff.id)
                ? { ...handoff, status: "superseded" as const }
                : handoff,
            ),
            ...(sideChatContext === "" || sideChatHandoff === undefined ? [] : [sideChatHandoff]),
          ];
          const context = [delivery.context, sideChatContext, restartNote]
            .filter((part) => part !== "")
            .join("\n\n");
          const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
          const startInput = noteContinuation ? promptedInput : turnInput;
          const { resume: _resume, ...contextInput } = startInput;
          const { message: resumeMessage, resume: _resumeIntent, ...resumeInput } = startInput;
          const missedAttachments =
            compact || slashCommand
              ? []
              : retryHandoff.attachments.filter(
                  (missed) =>
                    !turnInput.message.attachments.some((current) => current.id === missed.id),
                );
          // Like pending history, pending images need a prompt; native resume carries none.
          const prompted = context !== "" || missedAttachments.length > 0;
          // A resume that must be prompted still needs a request, or the agent has nothing to do.
          const requestText =
            turnInput.resume && prompted && turnUserText === "" ? RESUME_PROMPT : turnUserText;
          let baseText = slashCommand ? turnUserText : withInlineContext(context, requestText);
          let text = baseText;
          if (recallEligible && !compact && !turnInput.resume && requestText.trim() !== "") {
            const promptDelimiterCost = Buffer.byteLength(withInlineContext(" ", "")) - 1;
            const joinBytes = context === "" ? promptDelimiterCost : 2;
            const requiredExtra =
              attachmentTokenAllowance(missedAttachments) +
              (sideChatContext === "" ? 0 : historyCost([], sideChatContext)) +
              (context === ""
                ? 0
                : promptDelimiterCost + (restartNote !== "" && delivery.context !== "" ? 2 : 0));
            const remainingWindowBytes =
              (yield* budget) - delivery.historyCost - requiredExtra - joinBytes;
            const remainingPromptBytes =
              PROVIDER_SEND_TURN_MAX_INPUT_CHARS - Buffer.byteLength(text) - joinBytes;
            const byteBudget = Math.max(
              0,
              Math.min(2_048 - joinBytes, remainingWindowBytes, remainingPromptBytes),
            );
            if (byteBudget > 0) {
              const recalled = yield* Effect.gen(function* () {
                const { recallMode, profile } = yield* privateMemory.authorizeRun(memoryRun);
                if (profile !== resolvedTargetProfileId) return undefined;
                const digest = yield* memoryBank.buildPromptDigest(
                  {
                    projectId: memoryRun.projectId,
                    recallMode,
                    profile,
                    providerDriver: providerThread.driver,
                    ...(resolvedTargetRepositoryIdentity === undefined
                      ? {}
                      : { repositoryIdentity: resolvedTargetRepositoryIdentity }),
                  },
                  { query: promptText, byteBudget },
                );
                if (digest.bytes === 0) return undefined;
                const combined = withInlineContext(
                  context === "" ? digest.text : [context, digest.text].join("\n\n"),
                  requestText,
                );
                if (
                  combined.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS ||
                  promptByteLength(combined) - promptByteLength(baseText) >
                    Math.min(2_048, remainingWindowBytes + joinBytes)
                )
                  return undefined;
                yield* privateMemory.admitRecall(memoryRun, recallMode);
                return combined;
              }).pipe(
                Effect.timeoutOption("80 millis"),
                Effect.map(Option.getOrUndefined),
                Effect.orElseSucceed(() => undefined),
              );
              if (recalled !== undefined) text = recalled;
            }
          }
          const allowed = yield* Effect.result(canContinue);
          if (allowed._tag === "Failure") {
            yield* delivery.unsent.pipe(Effect.ignore);
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: session.driver,
              threadId,
              providerThreadId: providerThread.id,
              runId,
              cause: allowed.failure,
            });
          }
          if (!(yield* isCurrentAttemptInStatus("running"))) return;
          if (providerMessage.delegatedCompletion !== undefined) {
            const latestTurnUserText = yield* resolveActiveDelegatedCompletionUserText;
            if (latestTurnUserText === null) {
              yield* delivery.unsent.pipe(Effect.ignore);
              yield* abortUnstartedDelegatedWake;
              return;
            }
            if (latestTurnUserText !== requestText) {
              const latestRequestText =
                turnInput.resume && prompted && latestTurnUserText === ""
                  ? RESUME_PROMPT
                  : latestTurnUserText;
              baseText = slashCommand
                ? latestTurnUserText
                : withInlineContext(context, latestRequestText);
              text = baseText;
            }
          }
          let offerRecorded = false;
          const onPromptOffer = Effect.suspend(() => {
            // An adapter can send the same prompt again, also after its delivery was recorded.
            if (offerRecorded) return Effect.void;
            return inlineDeliveryLock.withPermits(1)(
              Effect.suspend(() => (promptDroppedOnTerminal ? Effect.void : delivery.offered)).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    offerRecorded = true;
                  }),
                ),
                // Sent without this mark, a lost acceptance would send the history twice.
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: session.driver,
                      threadId,
                      providerThreadId: runningProviderThread.id,
                      runId: run.id,
                      cause,
                      refusedBeforePrompt: true,
                    }),
                ),
              ),
            );
          });
          const operation =
            turnInput.resume && !prompted
              ? (session.resumeTurn?.({ ...resumeInput, messageId: resumeMessage.messageId }) ??
                Effect.fail(
                  new ProviderAdapter.ProviderResumeUnsupportedError({
                    driver: session.driver,
                    providerThreadId: providerThread.id,
                  }),
                ))
              : start({
                  ...(prompted ? contextInput : startInput),
                  message: {
                    ...turnInput.message,
                    text,
                    ...(missedAttachments.length === 0
                      ? {}
                      : { attachments: [...missedAttachments, ...turnInput.message.attachments] }),
                  },
                  ...(providerMessage.delegatedCompletion === undefined
                    ? {}
                    : {
                        resolveLatestMessageText: () =>
                          resolveDelegatedMessageTextForAdapter.pipe(
                            Effect.map((latest) => {
                              if (latest === null) return null;
                              const latestRequest =
                                turnInput.resume && prompted && latest === ""
                                  ? RESUME_PROMPT
                                  : latest;
                              return slashCommand
                                ? latest
                                : withInlineContext(context, latestRequest);
                            }),
                          ),
                      }),
                  ...(text === turnUserText
                    ? {}
                    : { inlineContextLength: text.length - turnUserText.length }),
                  ...(delivery.inlineHandoffs.length === 0 ? {} : { onPromptOffer }),
                });
          const safeOperation =
            text === baseText
              ? operation
              : operation.pipe(
                  Effect.withTracerEnabled(false),
                  Effect.mapError(
                    (error) =>
                      new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: session.driver,
                        threadId,
                        providerThreadId: providerThread.id,
                        runId,
                        refusedBeforePrompt: refusedBeforePrompt(error),
                      }),
                  ),
                );
          yield* safeOperation.pipe(
            // Clear pending handoff markers for refused prompts so the next turn retains the native session.
            Effect.tapError((error) =>
              refusedBeforePrompt(error)
                ? delivery.unsent.pipe(
                    Effect.catchCause(() =>
                      Effect.logWarning("Failed to restore unsent context handoffs", {
                        runId: run.id,
                      }),
                    ),
                  )
                : Effect.void,
            ),
          );
          if (adapterSawDisposedWake) {
            yield* delivery.unsent.pipe(
              Effect.catchCause(() =>
                Effect.logWarning("Failed to restore unsent context handoffs", {
                  runId: run.id,
                }),
              ),
            );
            yield* abortUnstartedDelegatedWake;
            return;
          }
          // Serialize acceptance writes against dropped-terminal restoration so neither overwrites the other.
          yield* inlineDeliveryLock.withPermits(1)(
            Effect.gen(function* () {
              if (promptDroppedOnTerminal) return;
              // After provider acceptance, failed delivery bookkeeping must not stop live ingestion.
              const nativeThreadId = runningProviderThread.nativeThreadRef?.nativeId;
              yield* Effect.forEach(
                [
                  delivery.delivered,
                  ...(sideChatContext === "" ||
                  sideChatHandoff === undefined ||
                  nativeThreadId == null
                    ? []
                    : [
                        persistHandoff({
                          ...sideChatHandoff,
                          toProviderThreadId: runningProviderThread.id,
                          delivery: { nativeThreadId, status: "inline" as const, itemIds: [] },
                        }),
                      ]),
                ],
                (record) =>
                  record.pipe(
                    Effect.catchCause(() =>
                      Effect.logWarning("Failed to record accepted context handoff delivery", {
                        runId: run.id,
                        deliveryStatus: "pending",
                      }),
                    ),
                  ),
                { discard: true },
              );
            }),
          );
        },
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterTurnStartError"
            ? cause
            : new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                providerThreadId: providerThread.id,
                runId: run.id,
                cause,
              }),
        ),
      );
      const deliverySession =
        carriesPendingContext || privateThread
          ? makeDeliverySession(session, startWithHandoffs)
          : providerMessage.delegatedCompletion !== undefined
            ? {
                ...session,
                startTurn: (turnInput: Parameters<typeof session.startTurn>[0]) =>
                  resolveActiveDelegatedCompletionUserText.pipe(
                    Effect.flatMap((latestText) =>
                      latestText !== null
                        ? session
                            .startTurn({
                              ...turnInput,
                              message: {
                                ...turnInput.message,
                                text: latestText,
                              },
                              resolveLatestMessageText: () => resolveDelegatedMessageTextForAdapter,
                            })
                            .pipe(
                              Effect.andThen(
                                Effect.suspend(() =>
                                  adapterSawDisposedWake
                                    ? abortUnstartedDelegatedWake
                                    : Effect.void,
                                ),
                              ),
                            )
                        : abortUnstartedDelegatedWake,
                    ),
                    Effect.mapError((cause) =>
                      cause._tag === "ProviderAdapterTurnStartError"
                        ? cause
                        : new ProviderAdapter.ProviderAdapterTurnStartError({
                            driver: session.driver,
                            threadId: projection.thread.id,
                            providerThreadId: providerThread.id,
                            runId: run.id,
                            cause,
                          }),
                    ),
                  ),
              }
            : session;
      return runExecution.startRootRun({
        commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
        appThread: projection.thread,
        providerSessionId,
        session: deliverySession,
        run: runningRun,
        rootNode: runningRootNode,
        checkpointScope,
        providerThread: runningProviderThread,
        attempt: runningAttempt,
        attemptId: attempt.id,
        baseline,
        loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
        relatedThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
        relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
        ),
        providerTurnOrdinal:
          Math.max(
            0,
            ...projection.providerTurns
              .filter((turn) => turn.providerThreadId === providerThread.id)
              .map((turn) => turn.ordinal),
          ) + 1,
        resume,
        nativeThreadHasTurns:
          nativeInputRunIds.size > 0 ||
          (legacyInputRunIds.size > 0 &&
            sameNativeThread &&
            !acceptedAttempts.some((source) => source.nativeThreadId !== undefined)),
        shouldStartProviderTurn:
          providerMessage.delegatedCompletion === undefined
            ? runControls.shouldStartProviderTurn
            : () =>
                runControls
                  .shouldStartProviderTurn()
                  .pipe(
                    Effect.flatMap((shouldStart) =>
                      !shouldStart
                        ? Effect.succeed(false)
                        : resolveActiveDelegatedCompletionUserText.pipe(
                            Effect.flatMap((latestText) =>
                              latestText !== null
                                ? Effect.succeed(true)
                                : abortUnstartedDelegatedWake.pipe(Effect.as(false)),
                            ),
                          ),
                    ),
                  ),
        wasAbortedBeforeStart: () => abortedBeforeStart,
        shouldFinalizeRun: runControls.shouldFinalizeRun,
        hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
        loadRunInterruptReason: runControls.loadRunInterruptReason,
        hasWorkspaceMoved: runControls.hasWorkspaceMoved,
        loadDroppedInlineHandoffs: () =>
          inlineDeliveryLock.withPermits(1)(
            Effect.sync(() => {
              promptDroppedOnTerminal = true;
              return inlineDeliveredHandoffs;
            }),
          ),
        loadUnsettledWork: runControls.loadUnsettledWork,
        message: {
          messageId: message.id,
          text: turnUserText,
          attachments: promptAttachments,
          ...(carriedSteerMessageIds.length === 0 ? {} : { carriedSteerMessageIds }),
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
        },
        modelSelection: run.modelSelection,
        runtimePolicy: turnRuntimePolicy,
        ...(lease.release === undefined
          ? {}
          : {
              remoteLease: {
                release: lease.release,
                pinForCapture: () => {
                  routes?.pinForCheckpointCapture(threadId, 15_000, {
                    onlyIfCaptureServiceActive: true,
                  });
                },
                accept: () => {
                  lease.transferred = true;
                },
              },
            }),
      });
    });

    const startWithWorkspaceLease: ProviderTurnStartServiceV2Shape["start"] = Effect.fn(
      "ProviderTurnStartService.start",
    )(
      function* (input) {
        const lease: { release?: () => void; transferred?: boolean } = {};
        let startingRun: OrchestrationV2Run | undefined;
        const captureStartingRun = (run: OrchestrationV2Run) => {
          startingRun = run;
        };
        return yield* Effect.gen(function* () {
          // Storage cleanup removes worktrees under the same lease. Only startup
          // holds it; the provider turn runs after it is released.
          const { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
          const cwd =
            thread.worktreePath ??
            (yield* projects
              .getById(thread.projectId, { includeDeleted: true })
              .pipe(Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot)));
          // Settling a turn a restart cut off changes what a start reads, so it starts once more.
          let abortWriteFailed = false;
          const markAbortWriteFailed = () => {
            abortWriteFailed = true;
          };
          const startSettled = start(input, captureStartingRun, markAbortWriteFailed, lease).pipe(
            Effect.filterOrElse(
              (started) => started !== CUT_TURN_SETTLED,
              () => start(input, captureStartingRun, markAbortWriteFailed, lease),
            ),
            Effect.map((started) => (started === CUT_TURN_SETTLED ? undefined : started)),
          );
          const providerTurn = yield* cwd === undefined
            ? startSettled
            : withTurnStartReservation(
                fileSystem,
                path,
                path.resolve(cwd),
                thread.worktreePath === null
                  ? startSettled
                  : withWorkspaceLease(path.resolve(thread.worktreePath), startSettled),
              );
          if (providerTurn !== undefined && "worktreeSetup" in providerTurn) {
            yield* providerTurn.worktreeSetup;
          } else if (providerTurn !== undefined) {
            // Run execution owns finalization after the running write. Only rethrow when an
            // unstarted delegated wake failed both its abort write and fallback finalization
            // so the outbox retries and settles the still-running wake.
            yield* providerTurn.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause) && !abortWriteFailed,
                (cause) =>
                  Effect.logWarning(
                    "Run execution failed after starting",
                    { runId: input.runId },
                    cause,
                  ),
              ),
            );
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (!lease.transferred) lease.release?.();
            }),
          ),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.fail(
                new ProviderTurnStartError({
                  runId: input.runId,
                  cause: Cause.squash(cause),
                  ...(startingRun?.activeAttemptId == null || startingRun.rootNodeId == null
                    ? {}
                    : {
                        attemptId: startingRun.activeAttemptId,
                        rootNodeId: startingRun.rootNodeId,
                      }),
                }),
              ),
          ),
        );
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderTurnStartError(cause)
              ? cause
              : new ProviderTurnStartError({ runId: input.runId, cause }),
          ),
        ),
    );
    return ProviderTurnStartServiceV2.of({
      start: startWithWorkspaceLease,
      failStartingRun: Effect.fn("ProviderTurnStartService.failStartingRun")(
        function* ({ threadId, runId, attemptId, rootNodeId, message }) {
          const projection = yield* projectionStore.getTurnStartContext(threadId, runId);
          const run = projection.runs.find((candidate) => candidate.id === runId);
          if (
            run === undefined ||
            run.activeAttemptId !== attemptId ||
            run.rootNodeId !== rootNodeId
          )
            return;
          if (run.status === "running") {
            yield* settleDisposedUnstartedWake(projection, run);
            return;
          }
          if (run.status !== "starting") return;
          const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
          const attempt = projection.attempts.find(
            (candidate) => candidate.id === run.activeAttemptId,
          );
          if (rootNode === undefined || attempt === undefined) {
            return yield* new ProviderTurnStartRunStateMissingError({ runId });
          }
          yield* settleRunBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: "provider-turn-start-failure",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: run.providerThreadId,
            item: {
              type: "error",
              title: "Turn failed to start",
              failure: makeProviderFailure({ message: message ?? START_GAVE_UP_MESSAGE }),
            },
          });
        },
        (effect, { runId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnStartRunStateMissingError(cause)
                ? cause
                : new ProviderTurnStartError({ runId, cause }),
            ),
          ),
      ),
    });
  }),
);
