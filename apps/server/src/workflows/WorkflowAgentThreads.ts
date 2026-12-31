// Agent steps as threads: a step's turn is an ordinary thread turn that was asked for a result.
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as QuotaRoutingService from "../usage/QuotaRoutingService.ts";
import * as Digest from "effect/crypto/Digest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { IterationSteps } from "./IterationSteps.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import {
  ProjectionStoreThreadNotFoundError,
  type ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isBuiltinMcpDisabledByEnv } from "../orchestration-v2/runOutput.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";
import {
  isProjectPath,
  launchOnContinue,
  WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import { noteReference } from "./runReferences.ts";
import { type IssueAddress, linkedPullRequestReferences, WorkflowForge } from "./WorkflowForge.ts";
import { withoutRoutineSpans } from "@t3tools/shared/observability";

// A turn can run for hours. Each look is bounded so a wait that lost its event is asked again.
const WAIT_SLICE = Duration.minutes(10);
const isMissingThread = Schema.is(ProjectionStoreThreadNotFoundError);

const errorDetail = (cause: unknown): string => {
  if (typeof cause === "object" && cause !== null && "cause" in cause) {
    const inner = Reflect.get(cause, "cause");
    if (typeof inner === "string" && inner.trim().length > 0) return inner;
    if (inner instanceof Error && inner.message.trim().length > 0) return inner.message;
  }
  return cause instanceof Error ? cause.message : String(cause);
};

const failed = (reason: string) => (cause: unknown) =>
  new WorkflowAgentError({
    reason: `${reason}: ${errorDetail(cause)}`,
  });

export const readFailedTurn = Effect.fn("WorkflowAgentThreads.readFailedTurn")(function* <E>(
  getThreadRecords: (
    threadId: ThreadId,
    fields: ReadonlyArray<"turnItems">,
    filter: ProjectionRecordFilter,
  ) => Effect.Effect<{ readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem> }, E>,
  threadId: ThreadId,
  run: OrchestrationV2Run,
) {
  const { turnItems } = yield* getThreadRecords(threadId, ["turnItems"], {
    turnItemRunId: run.id,
    turnItemTypes: ["error"],
    turnItemStatuses: ["failed"],
  }).pipe(Effect.mapError(failed("Could not read the turn failure")));
  const failure = latestRootProviderFailure(run, turnItems);
  if (failure?.class === "usage_limit") {
    return {
      ending: "failed" as const,
      detail: failure.resetAt ? `usage limit until ${failure.resetAt}` : "usage limit",
      reply: "",
      usageLimitResetAt: failure.resetAt ?? null,
      quotaFailure: {
        kind: "usage_limit" as const,
        turnId: run.id,
        instanceId: run.providerInstanceId,
        resetAt: failure.resetAt ?? null,
      },
    };
  }
  return { ending: "failed" as const, detail: run.status, reply: "" };
});

export const readCompletedTurn = Effect.fn("WorkflowAgentThreads.readCompletedTurn")(function* <E>(
  getThreadRecords: (
    threadId: ThreadId,
    fields: readonly ["messages", "turnItems", "providerTurns"],
    filter: ProjectionRecordFilter,
  ) => Effect.Effect<
    Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "providerTurns">,
    E
  >,
  threadId: ThreadId,
  run: OrchestrationV2Run,
) {
  const records = yield* getThreadRecords(threadId, ["messages", "turnItems", "providerTurns"], {
    messageRoles: ["assistant"],
    messageRunIds: [run.id],
    turnItemRunId: run.id,
    turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES],
    providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
  }).pipe(Effect.mapError(failed("Could not read the turn's reply")));
  return {
    ending: "completed" as const,
    detail: "",
    reply: subagentResultForRun(records, run).text,
    ...(run.output === undefined ? {} : { output: run.output.value }),
  };
});

export const isLocalWriterSettled = Effect.fn("WorkflowAgentThreads.isLocalWriterSettled")(
  function* <E>(
    turnId: string,
    records: {
      readonly thread: Pick<OrchestrationV2AppThread, "deletedAt">;
      readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
      readonly attempts: ReadonlyArray<Pick<OrchestrationV2RunAttempt, "status">>;
      readonly providerTurns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "status">>;
      readonly providerSessions: ReadonlyArray<Pick<OrchestrationV2ProviderSession, "status">>;
    } | null,
    hasPendingSessionDetach: Effect.Effect<boolean, E>,
  ) {
    if (records?.runs.some(({ status }) => !ThreadManagement.isTerminalRunStatus(status)))
      return false;
    if (records !== null && records.thread.deletedAt === null) {
      return (
        records.runs.some((run) => run.id === turnId) &&
        records.attempts.every(({ status }) => status !== "running") &&
        records.providerTurns.every(({ status }) => status !== "pending" && status !== "running")
      );
    }
    if (records?.providerSessions.some(({ status }) => status !== "stopped")) return false;
    // Deletion removes the session binding before its outbox effect detaches the runtime.
    return !(yield* hasPendingSessionDetach);
  },
);

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const linked = yield* WorkflowAgentLinks.make;
  const forge = yield* WorkflowForge;
  const iteration = Option.getOrUndefined(yield* Effect.serviceOption(IterationSteps));
  const adapters = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderAdapterRegistry.ProviderAdapterRegistryV2),
  );
  const quotaRouting = Option.getOrUndefined(
    yield* Effect.serviceOption(QuotaRoutingService.QuotaRoutingService),
  );
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  // A tracker that is down must not cost the step its agent.
  const showIssue = (issue: IssueAddress | undefined, threadId: string) =>
    issue === undefined
      ? Effect.void
      : forge.issues.read(issue).pipe(
          Effect.flatMap((detail) =>
            threadIssues.link({
              threadId: ThreadId.make(threadId),
              ref: {
                projectId: detail.projectId,
                tracker: detail.tracker,
                host: detail.host,
                scope: detail.scope,
                key: detail.key,
              },
              url: detail.url,
              displayKey: detail.displayKey,
              title: detail.title,
              source: "agent",
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not link a workflow agent's thread to its issue", {
              threadId,
              reason: error.message,
            }),
          ),
        );
  // What the agent opened or linked while it worked is part of what its step touched.
  const noteLinked = (threadId: ThreadId, sinceMillis: number | undefined) =>
    threads.getThreadShell(threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null
          ? Effect.void
          : Effect.forEach(linkedPullRequestReferences(shell, sinceMillis), noteReference, {
              discard: true,
            }),
      ),
      Effect.ignore,
    );
  const here = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  /** The linked environment a step names, or nothing when it names this one. */
  const elsewhere = (environment: string | undefined) =>
    environment === here ? undefined : environment;

  // Thread, message and command ids all derive from the step's key, so a start that is asked for
  // again after a crash finds the turn it already started.
  const idOf = Effect.fn("WorkflowAgentThreads.idOf")(function* (key: string) {
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(key))
      .pipe(Effect.mapError(failed("Could not derive the turn's id")));
    return `workflow:${Hex.encode(hash)}`;
  });

  const projectDefaults = Effect.fn("WorkflowAgentThreads.projectDefaults")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project)) {
      return yield* new WorkflowAgentError({ reason: `Project ${projectId} was not found.` });
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings")),
    );
    return resolveProjectSettings(current, projectId, project.value).settings;
  });

  const projectIdOf = Effect.fn("WorkflowAgentThreads.projectIdOf")(function* (project: string) {
    if (!isProjectPath(project)) return ProjectId.make(project);
    const found = yield* projects
      .getByWorkspaceRoot(project)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(found)) {
      return yield* new WorkflowAgentError({
        reason: `No project is registered at ${project}.`,
      });
    }
    return found.value.id;
  });

  const agents = WorkflowAgents.of({
    isSettled: Effect.fn("WorkflowAgentThreads.isSettled")(function* (turn) {
      if (elsewhere(turn.environment) !== undefined) {
        return yield* new WorkflowAgentError({
          reason: "Cannot confirm a linked workspace writer settled.",
        });
      }
      const threadId = ThreadId.make(turn.threadId);
      const records = yield* threads
        .getThreadRecords(threadId, ["runs", "attempts", "providerTurns", "providerSessions"])
        .pipe(
          Effect.catchIf(
            (error) => error._tag === "OrchestratorProjectionError" && isMissingThread(error.cause),
            () => Effect.succeed(null),
          ),
          Effect.mapError(failed("Could not confirm the writer settled")),
        );
      return yield* isLocalWriterSettled(
        turn.turnId,
        records,
        outbox.hasPendingSessionDetach(threadId),
      ).pipe(Effect.mapError(failed("Could not confirm the writer settled")));
    }),
    isRemoteWorkspaceBound: Effect.fn("WorkflowAgentThreads.isRemoteWorkspaceBound")(() =>
      Effect.succeed(false),
    ),
    start: Effect.fn("WorkflowAgentThreads.start")(function* (input) {
      const id = yield* idOf(input.key);
      const environment = elsewhere(input.environment);
      if (environment !== undefined) {
        if (input.localWorkspaceOnly) {
          return yield* new WorkflowAgentError({
            reason: "This agent step must run on this server.",
          });
        }
        return yield* linked.start(input, environment, id, here);
      }
      const commandId = CommandId.make(id);
      const autonomous = input.origin.workflow === "autonomous-iteration";
      const authorizeIteration = (
        projectId: ProjectId,
        path: string | null,
        branch: string | undefined,
      ) => {
        if (!autonomous) return Effect.void;
        if (
          iteration === undefined ||
          path === null ||
          input.workflowVersion === undefined ||
          !input.localWorkspaceOnly
        )
          return Effect.fail(
            new WorkflowAgentError({
              reason: "Autonomous iteration requires its owned local worktree.",
            }),
          );
        return iteration
          .authorizeAgent(
            { ...input.origin, version: input.workflowVersion },
            projectId,
            path,
            branch,
          )
          .pipe(
            Effect.mapError(
              () =>
                new WorkflowAgentError({
                  reason: "The iteration no longer owns this proposal or worktree.",
                }),
            ),
          );
      };
      const messageId = MessageId.make(id);
      const jsonReplyOnly =
        input.outputSchema !== undefined &&
        input.allowJsonReply === true &&
        isBuiltinMcpDisabledByEnv();
      const outputSchema =
        input.outputSchema === undefined || jsonReplyOnly
          ? {}
          : { outputSchema: input.outputSchema };

      const localWorkspace = input.localWorkspaceOnly ? { localWorkspaceOnly: true as const } : {};

      if (input.thread !== undefined) {
        if (input.launch !== undefined) return yield* launchOnContinue;
        const threadId = ThreadId.make(input.thread);
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(failed("Could not read the thread to continue")));
        if (shell === null || shell.deletedAt !== null) {
          return yield* new WorkflowAgentError({
            reason: `Thread ${input.thread} no longer exists, so it cannot be continued.`,
          });
        }
        yield* authorizeIteration(shell.projectId, shell.worktreePath, shell.branch ?? undefined);
        const sent = yield* threads
          .sendToThread({
            projectId: shell.projectId,
            commandId,
            threadId,
            messageId,
            text: input.prompt,
            attachments: [],
            mode: "queue",
            ...outputSchema,
            ...localWorkspace,
            ...(input.role === undefined ? {} : { taskRole: input.role }),
            workflowOwner: { environmentId: here, ...input.origin },
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.mapError(failed("Could not send to the thread")));
        yield* showIssue(input.issue, threadId);
        return {
          threadId,
          turnId: sent.run.id,
          ...(jsonReplyOnly ? { jsonReplyOnly: true } : {}),
        };
      }

      if (input.project === undefined) {
        return yield* new WorkflowAgentError({
          reason: "An agent step needs a `project` to start in, or a `thread` to continue.",
        });
      }
      const projectId = yield* projectIdOf(input.project);
      const workspace = input.launch?.workspace;
      yield* authorizeIteration(
        projectId,
        workspace?.type === "existing_worktree" ? workspace.worktreePath : null,
        workspace?.type === "existing_worktree" ? workspace.branch : undefined,
      );
      const defaults = yield* projectDefaults(projectId);
      let modelSelection: ModelSelection | undefined =
        input.model === undefined
          ? (resolveNewThreadModelSelection({
              defaultSelection: defaults.defaultModelSelection,
              fallbackSelection: defaults.fallbackModelSelection,
              providers: yield* providers.getProviders,
              settings: defaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection ?? undefined)
          : {
              instanceId: ProviderInstanceId.make(input.model.instanceId),
              model: input.model.model,
              ...(input.model.options === undefined ? {} : { options: input.model.options }),
            };
      if (input.model === undefined && modelSelection !== undefined && quotaRouting !== undefined) {
        const runtimeMode = input.launch?.runtimeMode ?? defaults.defaultRuntimeMode;
        if (defaults.modelOrchestration.enabled) {
          const { chain, exhaustedFallbackSelection } =
            QuotaRoutingService.resolveDefaultLaunchModelChain({
              orchestration: defaults.modelOrchestration,
              defaultSelection: modelSelection,
              taskRole: input.role,
            });
          const routed = yield* quotaRouting.selectForChain({
            chain,
            projectId,
            runtimeMode,
            allowBalanceRelay: true,
          });
          modelSelection = Option.isSome(routed)
            ? routed.value.modelSelection
            : exhaustedFallbackSelection;
        } else {
          const healthy = yield* quotaRouting.isInstanceHealthyForModel({
            instanceId: modelSelection.instanceId,
            model: modelSelection.model,
            projectId,
            runtimeMode,
          });
          if (!healthy) {
            const routed = yield* quotaRouting.selectForModel({
              model: modelSelection.model,
              sourceOptions: modelSelection.options,
              preferredInstanceId: modelSelection.instanceId,
              projectId,
              runtimeMode,
              allowBalanceRelay: false,
            });
            if (Option.isSome(routed)) {
              modelSelection = routed.value.modelSelection;
            }
          }
        }
      }
      if (modelSelection === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Project ${input.project} has no default model. Give the agent step a \`model\`.`,
        });
      }
      if (autonomous && input.launch?.interactionMode === "plan") {
        if (adapters === undefined)
          return yield* new WorkflowAgentError({
            reason: "The review provider could not be verified.",
          });
        const capabilities = yield* adapters.get(modelSelection.instanceId).pipe(
          Effect.flatMap((adapter) => adapter.getCapabilities()),
          Effect.mapError(failed("Could not check the review provider")),
        );
        if (!capabilities.planning.supportsPlanInteractionMode)
          return yield* new WorkflowAgentError({
            reason: "This review provider cannot enforce Plan mode.",
          });
      }
      const launched = yield* launches
        .launch({
          commandId,
          threadId: ThreadId.make(id),
          projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection,
          runtimeMode: input.launch?.runtimeMode ?? defaults.defaultRuntimeMode,
          interactionMode: input.launch?.interactionMode ?? "default",
          ...(input.launch?.allowPlanFallback === true ? { allowPlanFallback: true } : {}),
          workspaceStrategy: input.launch?.workspace ?? { type: "root" },
          initialMessage: {
            messageId,
            text: input.prompt,
            attachments: [],
            ...outputSchema,
            ...localWorkspace,
            ...(input.role === undefined ? {} : { taskRole: input.role }),
          },
          createdBy: "system",
          creationSource: "server",
          workflowRun: { environmentId: here, ...input.origin },
        })
        .pipe(Effect.mapError(failed("Could not start the thread")));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${launched.threadId} started without a turn for its first message.`,
        });
      }
      yield* showIssue(input.issue, launched.threadId);
      return {
        threadId: launched.threadId,
        turnId: run.id,
        ...(jsonReplyOnly ? { jsonReplyOnly: true } : {}),
      };
    }),
    result: Effect.fn("WorkflowAgentThreads.result")(function* (turn, options) {
      const environment = elsewhere(turn.environment);
      if (environment !== undefined) return yield* linked.result(turn, environment, options);
      const threadId = ThreadId.make(turn.threadId);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${turn.threadId} no longer exists.`,
        });
      }
      // The newest turn already seen to end without the result, so quiet is not restarted by it.
      let quietSince = -1;
      while (true) {
        const waited = yield* threads
          .waitForThread({
            projectId: shell.projectId,
            threadId,
            runId: turn.turnId as RunId,
            timeoutMs: Duration.toMillis(WAIT_SLICE),
          })
          .pipe(Effect.mapError(failed("Could not wait for the turn")));
        let run = waited.run;
        if (waited.timedOut || run === null) continue;
        // The agent may have ended its turn to wait for something that will wake it.
        const quiet = options?.quiet;
        const owes = (candidate: NonNullable<typeof waited.run>) =>
          !isBuiltinMcpDisabledByEnv() &&
          candidate.status === "completed" &&
          candidate.outputSchema !== undefined &&
          candidate.output === undefined;
        while (owes(run)) {
          if (quiet === undefined) break;
          const owed: ThreadManagement.ThreadManagementWaitResult = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              runId: run.id,
              untilOutput: true,
              timeoutMs: Duration.toMillis(quiet),
            })
            .pipe(Effect.mapError(failed("Could not wait for the turn's result")));
          if (owed.run === null) break;
          const settledUnanswered =
            !owed.timedOut && owed.run.id === run.id && owed.run.output === undefined;
          run = owed.run;
          if (settledUnanswered) break;
          if (!owed.timedOut) continue;
          // Quiet is counted from the thread's last turn, so one under way is waited out first.
          const latest = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              timeoutMs: Duration.toMillis(WAIT_SLICE),
            })
            .pipe(Effect.mapError(failed("Could not wait for the thread")));
          if (latest.run === null || latest.run.id === run.id) break;
          if (!latest.timedOut && latest.run.ordinal <= quietSince) break;
          quietSince = latest.timedOut ? quietSince : latest.run.ordinal;
        }
        yield* noteLinked(threadId, turn.startedAt);
        if (run.status === "failed") {
          return yield* readFailedTurn(threads.getThreadRecords, threadId, run);
        }
        if (run.status !== "completed") {
          return { ending: "stopped" as const, detail: run.status, reply: "" };
        }
        return yield* readCompletedTurn(threads.getThreadRecords, threadId, run);
      }
    }),
    interrupt: Effect.fn("WorkflowAgentThreads.interrupt")(function* (target) {
      const environment = elsewhere(target.environment);
      if (environment !== undefined)
        return yield* linked.interrupt(target.threadId, environment, target.turnId);
      const thread = target.threadId;
      const threadId = ThreadId.make(thread);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) return "ended" as const;
      const stopped = yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId: CommandId.make(
            `workflow:interrupt:${thread}:${target.turnId ?? ""}:${yield* Clock.currentTimeMillis}`,
          ),
          reason: "Its workflow run was cancelled",
          ...(target.turnId === undefined ? {} : { runId: target.turnId as RunId }),
        })
        .pipe(Effect.mapError(failed("Could not stop the thread")));
      return stopped.type === "interrupt_requested" ? ("stopped" as const) : ("ended" as const);
    }),
  });
  // Thread launches and sends are user work, not engine bookkeeping, so they are never sampled.
  return WorkflowAgents.of({
    isRemoteWorkspaceBound: agents.isRemoteWorkspaceBound,
    isSettled: agents.isSettled,
    start: Effect.fnUntraced(function* (input) {
      return yield* withoutRoutineSpans(agents.start(input));
    }),
    result: Effect.fnUntraced(function* (turn, options) {
      return yield* withoutRoutineSpans(agents.result(turn, options));
    }),
    interrupt: Effect.fnUntraced(function* (target) {
      return yield* withoutRoutineSpans(agents.interrupt(target));
    }),
  });
});

export const layer = Layer.effect(WorkflowAgents, make);
