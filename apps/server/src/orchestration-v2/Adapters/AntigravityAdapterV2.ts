import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type ProviderSetupError,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityAppendsSystemPrompt,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySteersWithPrompt,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  legacyAntigravityFamily,
  type AntigravityAcpRuntimeInput,
  waitForAntigravityProfileMcpServers,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityExecutedModel,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import { antigravitySessionBelongsToOtherWorkspace } from "../../provider/acp/AntigravitySessionFiles.ts";
import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolMayChangeOutlivingSubagents,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import * as AntigravityUsageEstimate from "../../usage/AntigravityUsageEstimate.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");
// Updates agy sends only once it works on a prompt, unlike session metadata.
const ANTIGRAVITY_PROMPT_ACTIVITY: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

const AntigravityProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterV2RuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & {
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly remoteWorkspace?: boolean;
};

// A child transcript can still encode the thinking level in the model ID.
function subagentModelSelection(
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): ModelSelection | undefined {
  const listed = models.map(({ slug }) => slug);
  if (listed.includes(model)) return;
  const family = legacyAntigravityFamily(listed, model);
  if (!family) return;
  const level = model.slice(family.length + 1);
  const thinking = models
    .find(({ slug }) => slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (option) =>
        option.type === "select" &&
        option.role === "reasoning" &&
        option.options.some(({ id }) => id === level),
    );
  if (!thinking) return;
  return { instanceId, model: family, options: [{ id: thinking.id, value: level }] };
}

export interface AntigravityAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly makeRuntime: (
    input: AntigravityAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterV2Flavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: antigravitySwarmAddModel(toolCall),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

const ANTIGRAVITY_INACTIVITY_RESUME_PROMPT =
  "Continue where you left off. Your previous response stalled before finishing, so the session was restarted and resumed. If a command or state-changing action may already have run, verify its state before repeating it.";

const REMOTE_WORKSPACE_ANTIGRAVITY_INSTRUCTIONS = [
  "This thread is bound to a sandboxed workspace.",
  "Never call built-in local shell or filesystem tools (such as run_command, read_file, write_file, edit_file, list_dir, grep_search, or find_by_name) for project work: they are denied by the workspace sandbox, and denying a tool call cancels the current turn.",
  "Always use the `workspace` MCP server tools (`run_shell`, `read_files`, `write_files`, `list_files`, `search_files`, `orchestrator_capabilities`, `delegate_task`, etc.) to inspect, edit, test, or delegate work in the sandboxed workspace.",
].join("\n");

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly usageEstimate?: AntigravityUsageEstimate.AntigravityUsageEstimate["Service"] | undefined;
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterV2Options & AntigravityFlavorServices,
): AcpAdapterV2Flavor {
  const { instanceId, profileDirectory, usageEstimate } = options;
  const antigravityClientFileRoots = (cwd: string | null) =>
    cwd === null ? [options.host.paths.attachmentsDir] : [cwd, options.host.paths.attachmentsDir];
  const makeRuntime = Effect.fn("AntigravityAdapterV2.makeRuntime")(
    function* (input: AcpAdapterV2RuntimeInput) {
      const isRemote = input.runtimePolicy?.remoteWorkspace === true;
      const scope = yield* Scope.fork(yield* Effect.scope);
      const spawnedAt = yield* Clock.currentTimeMillis;
      let profileMcpChecked = isRemote || profileDirectory === undefined;
      let cancelEpoch = 0;
      const pendingMcpWaits = new Set<Deferred.Deferred<void>>();
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            remoteWorkspace: isRemote,
            clientFileReads: !isRemote,
            sessionSystemPromptAppend: isRemote
              ? REMOTE_WORKSPACE_ANTIGRAVITY_INSTRUCTIONS
              : PULL_REQUEST_LINKING_INSTRUCTIONS,
            eagerMcpServers: ["workspace"],
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      const startOrder = yield* Semaphore.make(1);
      let startupActivity: Deferred.Deferred<void> | undefined;
      let startupDone = false;
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      return {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (served === undefined || projectUpdate === undefined) return Effect.void;
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        prompt: Effect.fn("AntigravityAdapterV2.prompt")(function* (
          payload: Parameters<typeof runtime.prompt>[0],
          promptOptions?: Parameters<typeof runtime.prompt>[1],
        ) {
          if (startupDone || isRemote || profileDirectory === undefined) {
            reads.reset();
            return yield* runtime.prompt(payload, promptOptions);
          }
          // A steer sent while the first prompt starts up must reach agy after that prompt.
          const dispatched = promptOptions?.dispatched ?? (yield* Deferred.make<void>());
          const epochAtStart = cancelEpoch;
          const sending = yield* startOrder.withPermit(
            Effect.gen(function* () {
              // Stop cancels a prompt that waited for its turn as well as the one ahead of it.
              if (cancelEpoch !== epochAtStart) {
                yield* Deferred.succeed(dispatched, undefined);
                return undefined;
              }
              if (!profileMcpChecked) {
                const stopped = yield* Deferred.make<void>();
                pendingMcpWaits.add(stopped);
                const ready = yield* waitForAntigravityProfileMcpServers(
                  profileDirectory,
                  spawnedAt,
                ).pipe(
                  Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                  Effect.provideService(Path.Path, options.path),
                  Effect.as(true),
                  Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(false))),
                  Effect.ensuring(Effect.sync(() => pendingMcpWaits.delete(stopped))),
                );
                if (!ready || cancelEpoch !== epochAtStart) {
                  // Stop came before the prompt reached agy, so its cancel had nothing to target.
                  yield* Deferred.succeed(dispatched, undefined);
                  return undefined;
                }
                profileMcpChecked = true;
              }
              reads.reset();
              const first = startupDone ? undefined : yield* Deferred.make<void>();
              startupActivity = first;
              const sending = yield* runtime
                .prompt(payload, { ...promptOptions, dispatched })
                .pipe(Effect.forkChild({ startImmediately: true }));
              // agy takes concurrent prompts in any order, so a steer behind the first prompt
              // waits until agy works on it. Later prompts bypass the gate entirely.
              yield* Effect.raceFirst(
                Deferred.await(dispatched).pipe(
                  Effect.andThen(first === undefined ? Effect.void : Deferred.await(first)),
                ),
                Fiber.await(sending),
              );
              startupActivity = undefined;
              startupDone = true;
              return sending;
            }),
          );
          if (sending === undefined) return { stopReason: "cancelled" as const };
          return yield* Fiber.join(sending);
        }),
        cancel: Effect.suspend(() => {
          cancelEpoch += 1;
          const waits = [...pendingMcpWaits];
          pendingMcpWaits.clear();
          return Effect.forEach(waits, (wait) => Deferred.succeed(wait, undefined), {
            discard: true,
          });
        }).pipe(Effect.andThen(runtime.cancel)),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            const started =
              startupActivity !== undefined &&
              ANTIGRAVITY_PROMPT_ACTIVITY.has(notification.update.sessionUpdate)
                ? Deferred.succeed(startupActivity, undefined)
                : Effect.void;
            const update = plans(reads.repair(notification));
            return started.pipe(
              Effect.andThen(
                update === undefined ? Effect.void : updates.withPermit(handler(update)),
              ),
            );
          });
        },
        start: Effect.fn("AntigravityAdapterV2.start")(
          function* () {
            const { resumeSessionId } = input;
            if (
              !isRemote &&
              resumeSessionId !== undefined &&
              profileDirectory !== undefined &&
              (yield* antigravitySessionBelongsToOtherWorkspace({
                profileDirectory,
                sessionId: resumeSessionId,
                cwd: input.cwd,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                Effect.provideService(Path.Path, options.path),
              ))
            ) {
              // A failed resume makes the adapter start a fresh session with the thread's history.
              return yield* new EffectAcpErrors.AcpRequestError({
                code: -32602,
                method: "session/resume",
                errorMessage: "The Antigravity session belongs to another workspace.",
              });
            }
            return yield* runtime.start();
          },
          Effect.tap(
            (started) =>
              options.onSessionStarted?.(started, input.cwd, {
                resumed:
                  input.resumeSessionId !== undefined &&
                  started.sessionId === input.resumeSessionId,
              }) ?? Effect.void,
          ),
        ),
      } satisfies typeof runtime;
    },
    Effect.provideService(SecureRandom.SecureRandom, options.random),
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilitiesV2,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    // Antigravity freezes its toolbox per turn, so optional zxcz Code tools run through `tool_call`.
    deferMcpTools: "proxy",
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    preferResumeSession: true,
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    applyModelSelection: Effect.fn("AntigravityAdapterV2.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      return yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
    }),
    sessionModeForPolicy: (policy) =>
      policy.remoteWorkspace === true ? "default" : antigravityPermissionMode(policy.runtimeMode),
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, cwd) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          allowedRoots: antigravityClientFileRoots(cwd),
          request,
        }),
    },
    permissionDisposition: antigravityPermissionDisposition,
    approvalOptions: antigravityApprovalOptions,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "5 minutes",
    promptInactivityRecovery: {
      maxAttempts: 2,
      resumePrompt: ANTIGRAVITY_INACTIVITY_RESUME_PROMPT,
    },
    geminiPromptUsage: true,
    ...(usageEstimate === undefined
      ? {}
      : {
          observePromptTurn: Effect.fn("AntigravityAdapterV2.observePromptTurn")(function* ({
            runtimeModel,
          }) {
            const generation = yield* usageEstimate.begin(instanceId);
            if (generation === undefined) return undefined;
            const model = yield* runtimeModel;
            return ({ turn, promptCount, quotaEvidence }) => {
              if (turn.startedAt === null || turn.completedAt === null) return Effect.void;
              const usage = turn.turnTokenUsage;
              const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
              const completed = turn.status === "completed";
              const untouched =
                quotaEvidence !== undefined &&
                quotaEvidence.kind !== "ambiguous" &&
                quotaEvidence.reachedModel === false &&
                tokens === 0;
              return usageEstimate.record({
                instanceId,
                generation,
                attemptId: `${turn.runAttemptId ?? ""}:${turn.id}`,
                model,
                startedAt: DateTime.toEpochMillis(turn.startedAt),
                observedAt: DateTime.toEpochMillis(turn.completedAt),
                outcome: completed ? "success" : (quotaEvidence?.kind ?? "ambiguous"),
                tokens,
                calls: completed || quotaEvidence?.reachedModel === true || tokens > 0 ? 1 : 0,
                complete:
                  promptCount === 1 &&
                  usage?.hasSubagents !== true &&
                  (usage?.usageStatus === "complete" || untouched),
                retryAt:
                  quotaEvidence?.retry === undefined ? null : Math.ceil(quotaEvidence.retry.at),
                retrySource: quotaEvidence?.retry?.source ?? null,
              });
            };
          }),
        }),
    ...(profileDirectory === undefined
      ? {}
      : {
          watchPromptOutcome: (sessionId: string, evidence) =>
            watchAntigravityPromptOutcome(profileDirectory, sessionId, evidence?.observeQuota),
          subagentsOutlivingPrompt: ({ sessionId, nativeTaskIds, childSessionIds }) =>
            readAntigravityChildrenAtWork({
              profileDirectory,
              rootSessionId: sessionId,
              toolCallIds: nativeTaskIds,
              ...(childSessionIds === undefined ? {} : { childSessionIds }),
            }),
          toolMayChangeOutlivingSubagents: antigravityToolMayChangeOutlivingSubagents,
          outlivingSubagentsAtWork: ({ sessionId }) =>
            readAntigravityDetachedChildrenAtWork({ profileDirectory, rootSessionId: sessionId }),
          readSubagentTranscript: Effect.fn("AntigravityAdapterV2.readSubagentTranscript")(
            function* ({ sessionId, ...input }) {
              const transcript = yield* readAntigravitySubagentTranscript({
                ...input,
                profileDirectory,
                rootSessionId: sessionId,
              });
              if (!transcript.model || !options.models) return transcript;
              return {
                ...transcript,
                modelSelection: subagentModelSelection(
                  options.instanceId,
                  yield* options.models,
                  transcript.model,
                ),
              };
            },
          ),
          hasPendingReply: (sessionId: string) =>
            readAntigravityPendingReply({
              profileDirectory,
              sessionId,
            }),
          readPromptBackgroundActivity: (sessionId: string, agentStartedAt: number) =>
            readAntigravityPromptBackgroundActivity({
              profileDirectory,
              rootSessionId: sessionId,
              agentStartedAt,
            }),
          executedModel: (sessionId: string) =>
            readAntigravityExecutedModel({ profileDirectory, sessionId }),
        }),
  };
}

export const makeAntigravityAdapterV2 = Effect.fn("makeAntigravityAdapterV2")(function* (
  options: AntigravityAdapterV2Options,
) {
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
    usageEstimate: Option.getOrUndefined(
      yield* Effect.serviceOption(AntigravityUsageEstimate.AntigravityUsageEstimate),
    ),
  };
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
