import {
  CommandId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { resolveProjectAutoResumeLimitedThreads } from "@t3tools/shared/projectSettings";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoResetCreditService from "../usage/AutoResetCreditService.ts";
import * as QuotaRoutingService from "../usage/QuotaRoutingService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { quotaThreadBlocked } from "./usageLimitRecovery.ts";

export const MAX_HOT_FAILOVER_HOPS = 3;
const MAX_DISPATCH_ATTEMPTS = 3;

interface FailoverEligibilityContext {
  readonly failedRun: OrchestrationV2Run;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly thread: OrchestrationV2AppThread;
  readonly isBalanceRelay: boolean;
  readonly autoFailoverEnabled: boolean;
}

export function shouldAttemptQuotaFailover(input: FailoverEligibilityContext): boolean {
  const { failedRun, failure, runs, thread, isBalanceRelay, autoFailoverEnabled } = input;
  if (failedRun.status !== "failed") return false;
  if (latestExecutedRun(runs)?.id !== failedRun.id) return false;
  const eligibleFailure =
    failure.class === "usage_limit" ||
    (isBalanceRelay && QuotaRoutingService.isRelayBalanceExhaustedFailure(failure));
  if (!eligibleFailure) return false;
  if (!autoFailoverEnabled) return false;
  if (thread.limitRecovery?.cancelled === true) return false;
  if (runs.some((candidate) => candidate.status === "queued")) return false;
  return true;
}

function failoverRootRunId(
  run: OrchestrationV2Run,
  runsById: ReadonlyMap<OrchestrationV2Run["id"], OrchestrationV2Run>,
): OrchestrationV2Run["id"] {
  let current = run;
  const visited = new Set<OrchestrationV2Run["id"]>();
  while (!visited.has(current.id)) {
    visited.add(current.id);
    const parentId = current.quotaFailoverOfRunId ?? current.usageLimitContinuationOfRunId;
    const parent = parentId !== undefined ? runsById.get(parentId) : undefined;
    if (parent !== undefined) {
      current = parent;
      continue;
    }
    if (
      current.quotaContinuation !== undefined &&
      current.quotaContinuation.rootRunId !== current.id
    ) {
      const root = runsById.get(current.quotaContinuation.rootRunId);
      if (root !== undefined) {
        current = root;
        continue;
      }
      return current.quotaContinuation.rootRunId;
    }
    return current.id;
  }
  return current.id;
}

export function computeFailoverLineage(
  failedRun: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
): {
  readonly failoverHops: number;
  readonly triedInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly sameModelTriedInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly triedRouteKeys: ReadonlySet<string>;
} {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const rootRunId = failoverRootRunId(failedRun, runsById);
  const lineageRuns = runs.filter((run) => failoverRootRunId(run, runsById) === rootRunId);
  const failoverHops = lineageRuns.filter((run) => run.quotaFailoverOfRunId !== undefined).length;
  const triedInstanceIds = new Set<ProviderInstanceId>(
    lineageRuns.map((run) => run.providerInstanceId),
  );
  const sameModelTriedInstanceIds = new Set<ProviderInstanceId>(
    lineageRuns
      .filter((run) => run.modelSelection.model === failedRun.modelSelection.model)
      .map((run) => run.providerInstanceId),
  );
  const triedRouteKeys = new Set<string>(
    lineageRuns.map((run) => `${run.providerInstanceId}\0${run.modelSelection.model}`),
  );
  return { failoverHops, triedInstanceIds, sameModelTriedInstanceIds, triedRouteKeys };
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const quotaRoutingOption = yield* Effect.serviceOption(QuotaRoutingService.QuotaRoutingService);
    const autoResetOption = yield* Effect.serviceOption(
      AutoResetCreditService.AutoResetCreditService,
    );
    const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const usageLimitSourcesOption = yield* Effect.serviceOption(
      UsageLimitSources.UsageLimitSources,
    );
    const projectServiceOption = yield* Effect.serviceOption(ProjectService.ProjectService);
    const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathOption = yield* Effect.serviceOption(Path.Path);
    const mcpSessionRegistryOption = yield* Effect.serviceOption(
      McpSessionRegistry.McpSessionRegistry,
    );

    if (Option.isNone(quotaRoutingOption)) return;
    const quotaRouting = quotaRoutingOption.value;

    const isRemoteWorkspace = Effect.fnUntraced(function* (
      threadId: OrchestrationV2AppThread["id"],
      thread: OrchestrationV2AppThread,
    ) {
      if (
        Option.isSome(mcpSessionRegistryOption) &&
        mcpSessionRegistryOption.value.remoteRoutes instanceof RemoteBinding.RemoteRoutes &&
        mcpSessionRegistryOption.value.remoteRoutes.isKnownRemote(threadId)
      ) {
        return true;
      }
      if (RemoteBinding.isRemotePlaceholderPath(thread.worktreePath)) return true;
      let projectCwd: string | undefined;
      if (Option.isSome(projectServiceOption)) {
        const project = yield* projectServiceOption.value
          .getById(thread.projectId, { includeDeleted: true })
          .pipe(Effect.option);
        if (Option.isNone(project)) return true;
        projectCwd = Option.getOrUndefined(project.value)?.workspaceRoot;
        if (RemoteBinding.isRemotePlaceholderPath(projectCwd)) return true;
      }
      if (
        Option.isSome(serverConfigOption) &&
        Option.isSome(fsOption) &&
        Option.isSome(pathOption)
      ) {
        const bindings = yield* RemoteBinding.loadBindings().pipe(
          Effect.provideService(ServerConfig.ServerConfig, serverConfigOption.value),
          Effect.provideService(FileSystem.FileSystem, fsOption.value),
          Effect.provideService(Path.Path, pathOption.value),
          Effect.option,
        );
        if (Option.isNone(bindings)) return true;
        return RemoteBinding.isRemoteProjectOrPlaceholder(
          bindings.value,
          thread.projectId,
          projectCwd,
          thread.worktreePath,
        );
      }
      return false;
    });

    const handleFailedRun = Effect.fn("QuotaFailoverWorker.handleFailedRun")(function* (
      threadId: OrchestrationV2AppThread["id"],
      failedRunId: OrchestrationV2Run["id"],
    ) {
      const projection = yield* projections
        .getThreadRecords(threadId, ["runs", "turnItems", "runtimeRequests", "providerThreads"])
        .pipe(Effect.orElseSucceed(() => null));
      if (projection === null) return;
      const failedRun = projection.runs.find((candidate) => candidate.id === failedRunId);
      if (failedRun === undefined || failedRun.status !== "failed") return;
      if (latestExecutedRun(projection.runs)?.id !== failedRun.id) return;
      const failure = latestRootProviderFailure(failedRun, projection.turnItems);
      if (failure === null) return;

      const settings = yield* serverSettings.getSettings;
      const failedDriver =
        failedRun.providerThreadId == null
          ? undefined
          : projection.providerThreads.find((row) => row.id === failedRun.providerThreadId)?.driver;
      const isBalanceRelay =
        failedDriver !== undefined &&
        QuotaRoutingService.resolveProviderBillingKind(
          settings.providerInstances[failedRun.providerInstanceId],
          failedDriver,
        ) === "balance_relay";
      const relayExhausted =
        isBalanceRelay && QuotaRoutingService.isRelayBalanceExhaustedFailure(failure);
      if (failure.class !== "usage_limit" && !relayExhausted) return;

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const failedAtMs = failedRun.completedAt
        ? DateTime.toEpochMillis(failedRun.completedAt)
        : nowMs;
      const startedAtMs = failedRun.startedAt
        ? DateTime.toEpochMillis(failedRun.startedAt)
        : DateTime.toEpochMillis(failedRun.requestedAt);

      // Always cool down the exhausted source so new launches and delegations skip it.
      yield* quotaRouting.recordFailure({
        instanceId: failedRun.providerInstanceId,
        model: failedRun.modelSelection.model,
        resetAt: failure.class === "usage_limit" ? (failure.resetAt ?? null) : null,
        failedAtMs,
        startedAtMs,
        accountWide: relayExhausted && failure.class !== "usage_limit",
      });

      const autoFailoverEnabled =
        resolveProjectAutoResumeLimitedThreads(
          settings,
          projection.thread.projectId,
          serverSettings.managedPolicy,
        ) || settings.modelOrchestration.enabled;
      const canAttemptAutoFailover =
        shouldAttemptQuotaFailover({
          failedRun,
          failure,
          runs: projection.runs,
          thread: projection.thread,
          isBalanceRelay,
          autoFailoverEnabled,
        }) && !quotaThreadBlocked(projection, failedRun, nowMs);
      const { failoverHops, sameModelTriedInstanceIds, triedRouteKeys } = computeFailoverLineage(
        failedRun,
        projection.runs,
      );
      const canResumeFailedRun = canAttemptAutoFailover && failoverHops < MAX_HOT_FAILOVER_HOPS;

      // Try opted-in reset-credit redemption even when auto-failover is off so exhausted pools recover;
      // only auto-dispatch a resume turn when auto-failover eligibility, thread state, and hop caps allow it.
      if (failure.class === "usage_limit" && !isBalanceRelay && Option.isSome(autoResetOption)) {
        const redeemed = yield* autoResetOption.value
          .tryRedeemForFailure({
            instanceId: failedRun.providerInstanceId,
            failedAtMs,
          })
          .pipe(
            Effect.timeout("25 seconds"),
            Effect.orElseSucceed(() => ({ redeemed: false, quotaCleared: false })),
          );
        if (redeemed.redeemed && redeemed.quotaCleared && canResumeFailedRun) {
          const id = `limit-failover:${threadId}:${failedRun.id}:${failedRun.providerInstanceId}:redeem`;
          yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              messageId: MessageId.make(id),
              threadId,
              quotaFailoverOfRunId: failedRun.id,
              modelSelection: failedRun.modelSelection,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("quota-failover.same-instance-resume-failed", {
                  threadId,
                  runId: failedRun.id,
                  cause,
                }),
              ),
            );
          return;
        }
      }

      if (!canResumeFailedRun) {
        return;
      }

      const triedAccountKeys = new Set<string>();
      if (Option.isSome(providerRegistryOption) && Option.isSome(usageLimitSourcesOption)) {
        const providers = yield* providerRegistryOption.value.getProviders;
        const sources = yield* usageLimitSourcesOption.value.current;
        for (const instanceId of sameModelTriedInstanceIds) {
          const provider = providers.find((candidate) => candidate.instanceId === instanceId);
          if (!provider) continue;
          const identity = QuotaRoutingService.resolveProviderAccountIdentity(provider, sources);
          if (identity.kind === "single") triedAccountKeys.add(identity.key);
        }
      }

      const remoteWorkspace = yield* isRemoteWorkspace(threadId, projection.thread);
      const dispatchCandidate = Effect.fnUntraced(function* (
        target: OrchestrationV2Run["modelSelection"],
        eventName: string,
      ) {
        const id = `limit-failover:${threadId}:${failedRun.id}:${target.instanceId}:${target.model}`;
        const result = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            messageId: MessageId.make(id),
            threadId,
            quotaFailoverOfRunId: failedRun.id,
            modelSelection: target,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.result);
        if (result._tag === "Success") return true;
        yield* Effect.logWarning(eventName, {
          threadId,
          runId: failedRun.id,
          targetInstanceId: target.instanceId,
          targetModel: target.model,
          cause: result.failure,
        });
        return false;
      });

      const attemptedRouteKeys = new Set<string>(triedRouteKeys);
      let dispatchAttempts = 0;

      const sameModelExcludedInstances = new Set<ProviderInstanceId>(sameModelTriedInstanceIds);
      while (dispatchAttempts < MAX_DISPATCH_ATTEMPTS) {
        const nextRoute = yield* quotaRouting.selectForModel({
          model: failedRun.modelSelection.model,
          ...(failedDriver === undefined ? {} : { sourceDriver: failedDriver }),
          sourceOptions: failedRun.modelSelection.options,
          projectId: projection.thread.projectId,
          runtimeMode: projection.thread.runtimeMode,
          remoteWorkspace,
          allowBalanceRelay: settings.modelOrchestration.enabled,
          excludeInstanceIds: sameModelExcludedInstances,
          excludeAccountKeys: triedAccountKeys,
          nowMs,
        });
        if (Option.isNone(nextRoute)) break;
        const target = nextRoute.value.modelSelection;
        const routeKey = `${target.instanceId}\0${target.model}`;
        if (attemptedRouteKeys.has(routeKey)) {
          sameModelExcludedInstances.add(target.instanceId);
          continue;
        }
        attemptedRouteKeys.add(routeKey);
        dispatchAttempts += 1;
        if (yield* dispatchCandidate(target, "quota-failover.dispatch-failed")) return;
        sameModelExcludedInstances.add(target.instanceId);
      }

      if (!settings.modelOrchestration.enabled || dispatchAttempts >= MAX_DISPATCH_ATTEMPTS) return;

      const chain = QuotaRoutingService.resolveOrchestrationModelChain(
        settings.modelOrchestration,
        failedRun.taskRole ?? "primary",
      );
      let matchIndex = chain.findIndex(
        (entry) =>
          entry.instanceId === failedRun.providerInstanceId &&
          entry.model === failedRun.modelSelection.model,
      );
      if (matchIndex === -1) {
        matchIndex = chain.findIndex((entry) => entry.model === failedRun.modelSelection.model);
      }
      if (matchIndex === -1) return;

      for (const entry of chain.slice(matchIndex + 1)) {
        const rejectedForEntry = new Set<ProviderInstanceId>();
        while (dispatchAttempts < MAX_DISPATCH_ATTEMPTS) {
          // Do not exclude the old model's instance/account so another bucket (e.g. Antigravity 3p -> gemini) stays eligible.
          const nextRoute = yield* quotaRouting.selectForModel({
            model: entry.model,
            sourceOptions: entry.options,
            preferredInstanceId: entry.instanceId,
            projectId: projection.thread.projectId,
            runtimeMode: projection.thread.runtimeMode,
            remoteWorkspace,
            allowBalanceRelay: true,
            excludeInstanceIds: rejectedForEntry,
            nowMs,
          });
          if (Option.isNone(nextRoute)) break;
          const target = nextRoute.value.modelSelection;
          const routeKey = `${target.instanceId}\0${target.model}`;
          if (attemptedRouteKeys.has(routeKey)) {
            rejectedForEntry.add(target.instanceId);
            continue;
          }
          attemptedRouteKeys.add(routeKey);
          dispatchAttempts += 1;
          if (yield* dispatchCandidate(target, "quota-failover.cross-model-dispatch-failed")) {
            return;
          }
          rejectedForEntry.add(target.instanceId);
        }
        if (dispatchAttempts >= MAX_DISPATCH_ATTEMPTS) return;
      }
    });

    yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "run.updated" && event.payload.status === "failed"),
      Stream.runForEach((event) =>
        event.type === "run.updated"
          ? handleFailedRun(event.threadId, event.payload.id).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("quota-failover.handler-failed", {
                  threadId: event.threadId,
                  cause,
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.forkScoped,
    );
  }),
);
