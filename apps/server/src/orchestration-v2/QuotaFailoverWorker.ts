import {
  CommandId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { classifyProviderFailureForRouting } from "@t3tools/provider-core/server/failure";
import { buildQuotaContinuationPrompt } from "@t3tools/provider-core/server/handoffBudget";
import { modelSelectionsEqual } from "@t3tools/shared/model";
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
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoResetCreditService from "../usage/AutoResetCreditService.ts";
import * as QuotaRoutingService from "../usage/QuotaRoutingService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import { quotaThreadBlocked } from "./usageLimitRecovery.ts";

export const MAX_HOT_FAILOVER_HOPS = 3;
const MAX_TOTAL_FAILOVER_ATTEMPTS = 8;
const MAX_DISPATCH_ATTEMPTS = 3;
const MAX_BURST_RETRIES_PER_RUN = 2;
const MAX_TRANSIENT_RETRIES_PER_RUN = 2;
const FAILOVER_JITTER_MIN_MS = 1_000;
const FAILOVER_JITTER_MAX_MS = 3_000;
const PASSIVE_REFRESH_TIMEOUT_MS = 5_000;
const TERMINAL_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);
const NATIVE_MULTI_ACCOUNT_DRIVERS = new Set(["codex", "claudeAgent", "antigravity"]);

interface FailoverEligibilityContext {
  readonly failedRun: OrchestrationV2Run;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly thread: OrchestrationV2AppThread;
  readonly isBalanceRelay: boolean;
  readonly autoFailoverEnabled: boolean;
  readonly sameModelAccountFailover?: boolean | undefined;
}

function computeNaturalFailoverJitterMs(
  threadId: string,
  runId: string,
  minMs = FAILOVER_JITTER_MIN_MS,
  maxMs = FAILOVER_JITTER_MAX_MS,
): number {
  if (maxMs <= minMs) return Math.max(0, minMs);
  let hash = 2166136261;
  const seed = `${threadId}\0${runId}`;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const span = maxMs - minMs + 1;
  return minMs + ((hash >>> 0) % span);
}

export function shouldAttemptQuotaFailover(input: FailoverEligibilityContext): boolean {
  const {
    failedRun,
    failure,
    runs,
    thread,
    isBalanceRelay,
    autoFailoverEnabled,
    sameModelAccountFailover,
  } = input;
  if (failedRun.status !== "failed") return false;
  if (latestExecutedRun(runs)?.id !== failedRun.id) return false;
  const classification = classifyProviderFailureForRouting(failure, { isBalanceRelay });
  const eligibleFailure =
    classification.kind === "hard_quota_limit" ||
    classification.kind === "burst_rate_limit" ||
    classification.kind === "auth_revoked" ||
    classification.kind === "transient_server_error";
  if (!eligibleFailure) return false;
  if (!autoFailoverEnabled && sameModelAccountFailover !== true) return false;
  if (thread.limitRecovery?.cancelled === true) return false;
  if (runs.some((candidate) => candidate.status === "queued")) return false;
  return true;
}

function resolveBurstRetryParentRunId(
  run: OrchestrationV2Run,
  runsById: ReadonlyMap<OrchestrationV2Run["id"], OrchestrationV2Run>,
): OrchestrationV2Run["id"] | undefined {
  const msgId = String(run.userMessageId);
  if (!msgId.startsWith("burst-retry:")) return undefined;
  const threadPrefix = `burst-retry:${run.threadId}:`;
  const remainder = msgId.startsWith(threadPrefix)
    ? msgId.slice(threadPrefix.length)
    : msgId.slice("burst-retry:".length);
  if (runsById.has(remainder as OrchestrationV2Run["id"])) {
    return remainder as OrchestrationV2Run["id"];
  }
  const withoutAttempt = remainder.replace(/:\d+$/u, "");
  if (runsById.has(withoutAttempt as OrchestrationV2Run["id"])) {
    return withoutAttempt as OrchestrationV2Run["id"];
  }
  return undefined;
}

function failoverRootRunId(
  run: OrchestrationV2Run,
  runsById: ReadonlyMap<OrchestrationV2Run["id"], OrchestrationV2Run>,
): OrchestrationV2Run["id"] {
  let current = run;
  const visited = new Set<OrchestrationV2Run["id"]>();
  while (!visited.has(current.id)) {
    visited.add(current.id);
    const parentId =
      current.quotaFailoverOfRunId ??
      current.usageLimitContinuationOfRunId ??
      resolveBurstRetryParentRunId(current, runsById);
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
  options?: {
    readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
    readonly nowMs?: number | undefined;
  },
): {
  readonly failoverHops: number;
  readonly totalFailoverRuns: number;
  readonly sameAccountBurstRetries: number;
  readonly triedInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly sameModelTriedInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly triedRouteKeys: ReadonlySet<string>;
} {
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const rootRunId = failoverRootRunId(failedRun, runsById);
  const lineageRuns = runs.filter((run) => failoverRootRunId(run, runsById) === rootRunId);
  const failoverRuns = lineageRuns.filter(
    (run) =>
      run.quotaFailoverOfRunId !== undefined ||
      resolveBurstRetryParentRunId(run, runsById) !== undefined,
  );
  let failoverHops = 0;
  let sameAccountBurstRetries = 0;
  for (const run of failoverRuns) {
    const parentId = run.quotaFailoverOfRunId ?? resolveBurstRetryParentRunId(run, runsById);
    const parent = parentId !== undefined ? runsById.get(parentId) : undefined;
    // Same-instance in-place burst retries preserve Prompt Cache and never consume cross-account hops.
    if (parent !== undefined && parent.providerInstanceId === run.providerInstanceId) {
      const parentFailure =
        options?.turnItems !== undefined
          ? latestRootProviderFailure(parent, options.turnItems)
          : null;
      const parentIsBurst =
        parentFailure !== null &&
        classifyProviderFailureForRouting(parentFailure, { nowMs: options?.nowMs }).kind ===
          "burst_rate_limit";
      if (String(run.userMessageId).startsWith("burst-retry:") || parentIsBurst) {
        sameAccountBurstRetries += 1;
        continue;
      }
    }
    // Revoked credentials do not consume healthy hot-failover hops.
    if (options?.turnItems !== undefined && run.status === "failed") {
      const runFailure = latestRootProviderFailure(run, options.turnItems);
      if (
        runFailure !== null &&
        classifyProviderFailureForRouting(runFailure, { nowMs: options.nowMs }).kind ===
          "auth_revoked"
      ) {
        continue;
      }
    }
    failoverHops += 1;
  }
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
  return {
    failoverHops,
    totalFailoverRuns: failoverRuns.length,
    sameAccountBurstRetries,
    triedInstanceIds,
    sameModelTriedInstanceIds,
    triedRouteKeys,
  };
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
    const workerScope = yield* Effect.scope;

    const threadLocks = new Map<ThreadId, Semaphore.Semaphore>();
    const inFlightTerminalRuns = new Set<string>();
    const burstRetryCountByRootRun = new Map<string, number>();
    const transientRetryCountByRootRun = new Map<string, number>();
    const nonQuotaFailoverCountByThread = new Map<ThreadId, number>();

    const incrementBoundedCounter = (map: Map<string, number>, key: string) => {
      const next = (map.get(key) ?? 0) + 1;
      map.delete(key);
      map.set(key, next);
      if (map.size > 256) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      return next;
    };

    const getThreadLock = (threadId: ThreadId) => {
      let lock = threadLocks.get(threadId);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        threadLocks.set(threadId, lock);
      }
      return lock;
    };

    const callQuotaMethod = <A>(fn: (() => Effect.Effect<A>) | undefined, fallback: A) =>
      fn === undefined
        ? Effect.succeed(fallback)
        : Effect.suspend(fn).pipe(Effect.catchDefect(() => Effect.succeed(fallback)));

    const passiveRefreshUsage = (instanceId: ProviderInstanceId) =>
      Option.isSome(providerRegistryOption) &&
      typeof providerRegistryOption.value.refreshUsageLimits === "function"
        ? Effect.suspend(() => providerRegistryOption.value.refreshUsageLimits(instanceId)).pipe(
            Effect.timeoutOption(PASSIVE_REFRESH_TIMEOUT_MS),
            Effect.catchDefect(() => Effect.void),
            Effect.ignore,
          )
        : Effect.void;

    const resolveWorkspaceRoutingContext = Effect.fnUntraced(function* (
      threadId: OrchestrationV2AppThread["id"],
      thread: OrchestrationV2AppThread,
    ): Effect.fn.Return<{
      readonly remoteWorkspace: boolean;
      readonly disallowedDrivers: ReadonlyArray<ProviderDriverKind>;
    }> {
      let remoteWorkspace =
        (Option.isSome(mcpSessionRegistryOption) &&
          mcpSessionRegistryOption.value.remoteRoutes instanceof RemoteBinding.RemoteRoutes &&
          mcpSessionRegistryOption.value.remoteRoutes.isKnownRemote(threadId)) ||
        RemoteBinding.isRemotePlaceholderPath(thread.worktreePath);
      let projectCwd: string | undefined;
      if (Option.isSome(projectServiceOption)) {
        const project = yield* projectServiceOption.value
          .getById(thread.projectId, { includeDeleted: true })
          .pipe(Effect.option);
        if (Option.isNone(project)) {
          remoteWorkspace = true;
        } else {
          projectCwd = Option.getOrUndefined(project.value)?.workspaceRoot;
          if (RemoteBinding.isRemotePlaceholderPath(projectCwd)) {
            remoteWorkspace = true;
          }
        }
      }
      let disallowedDrivers: ReadonlyArray<ProviderDriverKind> = [];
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
        if (Option.isNone(bindings)) {
          remoteWorkspace = true;
        } else {
          disallowedDrivers = RemoteBinding.extractBindingDisallowedProviders(
            bindings.value,
            thread.projectId,
          );
          if (
            RemoteBinding.isRemoteProjectOrPlaceholder(
              bindings.value,
              thread.projectId,
              projectCwd,
              thread.worktreePath,
            )
          ) {
            remoteWorkspace = true;
          }
        }
      }
      return { remoteWorkspace, disallowedDrivers };
    });

    const handleCompletedRun = Effect.fn("QuotaFailoverWorker.handleCompletedRun")(function* (
      threadId: OrchestrationV2AppThread["id"],
      completedRunId: OrchestrationV2Run["id"],
      instanceId: ProviderInstanceId,
      startedAtMs?: number | undefined,
    ) {
      nonQuotaFailoverCountByThread.delete(threadId);
      yield* callQuotaMethod(
        () => quotaRouting.recordSuccess({ instanceId, runId: completedRunId, startedAtMs }),
        undefined,
      );

      // Passive piggyback refresh after a turn completes.
      yield* passiveRefreshUsage(instanceId);

      if (Option.isNone(providerRegistryOption)) return;
      const providers = yield* providerRegistryOption.value.getProviders.pipe(
        Effect.catchDefect(() => Effect.succeed([] as const)),
      );
      const currentProvider = providers.find((candidate) => candidate.instanceId === instanceId);
      if (
        currentProvider === undefined ||
        !NATIVE_MULTI_ACCOUNT_DRIVERS.has(currentProvider.driver)
      ) {
        return;
      }

      const projection = yield* projections
        .getThreadRecords(threadId, ["runs", "turnItems", "runtimeRequests"])
        .pipe(Effect.orElseSucceed(() => null));
      if (projection === null) return;
      const completedRun = projection.runs.find((candidate) => candidate.id === completedRunId);
      if (completedRun === undefined || completedRun.status !== "completed") return;
      if (latestExecutedRun(projection.runs)?.id !== completedRun.id) return;
      if (
        projection.thread.archivedAt !== null ||
        projection.thread.limitRecovery?.cancelled === true ||
        projection.thread.workflowRun !== undefined ||
        projection.runs.some(
          (candidate) => candidate.status === "queued" || candidate.status === "running",
        )
      ) {
        return;
      }
      // Do not overwrite if the user already changed modelSelection while the refresh ran.
      if (!modelSelectionsEqual(projection.thread.modelSelection, completedRun.modelSelection)) {
        return;
      }

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (
        !QuotaRoutingService.isSessionAtSoftThreshold(
          currentProvider,
          completedRun.modelSelection.model,
          nowMs,
        )
      ) {
        return;
      }

      const settings = yield* serverSettings.getSettings;
      const { remoteWorkspace, disallowedDrivers } = yield* resolveWorkspaceRoutingContext(
        threadId,
        projection.thread,
      );
      const autoResumeEnabled =
        resolveProjectAutoResumeLimitedThreads(
          settings,
          projection.thread.projectId,
          serverSettings.managedPolicy,
        ) || settings.modelOrchestration.enabled;
      const sameModelAccountFailover = yield* callQuotaMethod(
        () =>
          typeof quotaRouting.hasSameModelMultiAccountPool === "function"
            ? quotaRouting.hasSameModelMultiAccountPool({
                model: completedRun.modelSelection.model,
                projectId: projection.thread.projectId,
                runtimeMode: projection.thread.runtimeMode,
                remoteWorkspace,
                disallowedDrivers,
                driverKind: currentProvider.driver,
                settings,
              })
            : Effect.succeed(false),
        false,
      );
      if (!autoResumeEnabled && !sameModelAccountFailover) return;

      const sources = Option.isSome(usageLimitSourcesOption)
        ? yield* usageLimitSourcesOption.value.current.pipe(
            Effect.catchDefect(() => Effect.succeed([] as const)),
          )
        : [];
      const currentIdentity = QuotaRoutingService.resolveProviderAccountIdentity(
        currentProvider,
        sources,
      );
      const excludeAccountKeys = new Set<string>(
        currentIdentity.kind === "single" ? [currentIdentity.key] : [],
      );
      // Scan all healthy same-model/same-bucket native candidates until finding one with plentiful (<80%) headroom.
      const warmExcludedInstances = new Set<ProviderInstanceId>([instanceId]);
      let chosenWarmSelection: OrchestrationV2Run["modelSelection"] | undefined;
      for (;;) {
        const nextRoute = yield* quotaRouting.selectForModel({
          model: completedRun.modelSelection.model,
          sourceDriver: currentProvider.driver,
          driverKind: currentProvider.driver,
          sourceOptions: completedRun.modelSelection.options,
          projectId: projection.thread.projectId,
          runtimeMode: projection.thread.runtimeMode,
          remoteWorkspace,
          disallowedDrivers,
          allowBalanceRelay: false,
          excludeInstanceIds: warmExcludedInstances,
          excludeAccountKeys,
          reserveProbe: false,
          reserveConcurrency: false,
          nowMs,
        });
        if (Option.isNone(nextRoute)) break;
        const candidateProvider = nextRoute.value.provider;
        if (warmExcludedInstances.has(candidateProvider.instanceId)) break;
        if (
          QuotaRoutingService.hasPlentifulSessionHeadroom(
            candidateProvider,
            nextRoute.value.modelSelection.model,
            nowMs,
          )
        ) {
          chosenWarmSelection = nextRoute.value.modelSelection;
          break;
        }
        warmExcludedInstances.add(candidateProvider.instanceId);
      }
      if (chosenWarmSelection === undefined) return;

      // Re-verify thread selection is still idle and unchanged right before switching for next turn.
      const recheck = yield* projections
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => null));
      if (
        recheck === null ||
        latestExecutedRun(recheck.runs)?.id !== completedRun.id ||
        recheck.runs.some(
          (candidate) => candidate.status === "queued" || candidate.status === "running",
        ) ||
        !modelSelectionsEqual(recheck.thread.modelSelection, completedRun.modelSelection)
      ) {
        return;
      }

      const switchCommandId = CommandId.make(
        `warm-boundary-switch:${threadId}:${completedRun.id}:${chosenWarmSelection.instanceId}`,
      );
      yield* orchestrator
        .dispatch({
          type: "thread.model-selection.set",
          commandId: switchCommandId,
          threadId,
          modelSelection: chosenWarmSelection,
          expectedModelSelection: completedRun.modelSelection,
          expectedLatestRunId: completedRun.id,
        } as Parameters<typeof orchestrator.dispatch>[0])
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("quota-failover.warm-boundary-switch-failed", {
              threadId,
              runId: completedRun.id,
              targetInstanceId: chosenWarmSelection.instanceId,
              cause,
            }),
          ),
        );
    });

    const handleFailedRun = Effect.fn("QuotaFailoverWorker.handleFailedRun")(function* (
      threadId: OrchestrationV2AppThread["id"],
      failedRunId: OrchestrationV2Run["id"],
      failedProviderInstanceId: ProviderInstanceId,
    ) {
      let settledHalfOpenProbe = false;
      const releaseProbeIfUnsettled = Effect.suspend(() =>
        settledHalfOpenProbe
          ? Effect.void
          : callQuotaMethod(
              () =>
                quotaRouting.releaseHalfOpenProbe({
                  instanceId: failedProviderInstanceId,
                  runId: failedRunId,
                }),
              undefined,
            ),
      );
      yield* Effect.gen(function* () {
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
            : projection.providerThreads.find((row) => row.id === failedRun.providerThreadId)
                ?.driver;
        const isBalanceRelay =
          failedDriver !== undefined &&
          QuotaRoutingService.resolveProviderBillingKind(
            settings.providerInstances[failedRun.providerInstanceId],
            failedDriver,
          ) === "balance_relay";

        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const classification = classifyProviderFailureForRouting(failure, {
          nowMs,
          isBalanceRelay,
        });
        if (classification.kind === "non_routable") return;

        const failedAtMs = failedRun.completedAt
          ? DateTime.toEpochMillis(failedRun.completedAt)
          : nowMs;
        const startedAtMs = failedRun.startedAt
          ? DateTime.toEpochMillis(failedRun.startedAt)
          : DateTime.toEpochMillis(failedRun.requestedAt);

        const { remoteWorkspace, disallowedDrivers } = yield* resolveWorkspaceRoutingContext(
          threadId,
          projection.thread,
        );
        const autoResumeEnabled = resolveProjectAutoResumeLimitedThreads(
          settings,
          projection.thread.projectId,
          serverSettings.managedPolicy,
        );
        const sameModelAccountFailover = yield* callQuotaMethod(
          () =>
            typeof quotaRouting.hasSameModelMultiAccountPool === "function"
              ? quotaRouting.hasSameModelMultiAccountPool({
                  model: failedRun.modelSelection.model,
                  projectId: projection.thread.projectId,
                  runtimeMode: projection.thread.runtimeMode,
                  remoteWorkspace,
                  disallowedDrivers,
                  settings,
                })
              : Effect.succeed(false),
          false,
        );
        const autoFailoverEnabled = autoResumeEnabled || sameModelAccountFailover;

        const canStillResumeAfterSleep = Effect.fnUntraced(function* () {
          const latest = yield* projections
            .getThreadRecords(threadId, ["runs", "turnItems", "runtimeRequests"])
            .pipe(Effect.orElseSucceed(() => null));
          if (latest === null) return null;
          const currentRun = latest.runs.find((candidate) => candidate.id === failedRunId);
          if (currentRun === undefined || currentRun.status !== "failed") return null;
          if (latestExecutedRun(latest.runs)?.id !== currentRun.id) return null;
          if (latest.thread.limitRecovery?.cancelled === true) return null;
          if (latest.runs.some((candidate) => candidate.status === "queued")) return null;
          const wakeNowMs = DateTime.toEpochMillis(yield* DateTime.now);
          if (quotaThreadBlocked(latest, currentRun, wakeNowMs)) return null;
          return latest;
        });

        const runsById = new Map(projection.runs.map((run) => [run.id, run]));
        const rootRunId = failoverRootRunId(failedRun, runsById);
        const boundedTurnItems = turnItemsSinceContextBoundary({
          runs: projection.runs,
          turnItems: projection.turnItems,
        }).turnItems;

        // 1. Burst 429 (Retry-After <= 60s, not a 5h/7d window): record a short cooldown for new
        // allocations so other threads don't pile onto the 429 account, while retrying in place up to
        // MAX_BURST_RETRIES_PER_RUN; once exhausted, fall through to sibling failover if available.
        if (classification.kind === "burst_rate_limit") {
          const burstCooldownUntilIso = DateTime.formatIso(
            DateTime.makeUnsafe(nowMs + classification.retryAfterMs),
          );
          yield* callQuotaMethod(
            () =>
              quotaRouting.recordFailure({
                instanceId: failedRun.providerInstanceId,
                model: failedRun.modelSelection.model,
                resetAt: burstCooldownUntilIso,
                failedAtMs: nowMs,
                startedAtMs,
                failureKind: "quota",
              }),
            undefined,
          );
          const canAttempt =
            shouldAttemptQuotaFailover({
              failedRun,
              failure,
              runs: projection.runs,
              thread: projection.thread,
              isBalanceRelay,
              autoFailoverEnabled,
            }) && !quotaThreadBlocked(projection, failedRun, nowMs);
          const burstLineage = computeFailoverLineage(failedRun, projection.runs, {
            turnItems: projection.turnItems,
            nowMs,
          });
          const burstRetries = Math.max(
            burstRetryCountByRootRun.get(rootRunId) ?? 0,
            burstLineage.sameAccountBurstRetries,
          );
          if (!canAttempt) return;
          if (burstRetries < MAX_BURST_RETRIES_PER_RUN) {
            const nextBurstRetry = Math.max(
              incrementBoundedCounter(burstRetryCountByRootRun, rootRunId),
              burstRetries + 1,
            );
            const jitterMs = computeNaturalFailoverJitterMs(threadId, failedRun.id, 100, 500);
            yield* Effect.sleep(`${classification.retryAfterMs + jitterMs} millis`);
            const latestProjection = yield* canStillResumeAfterSleep();
            if (latestProjection === null) return;
            const id = `burst-retry:${threadId}:${failedRun.id}:${nextBurstRetry}`;
            yield* orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(id),
                messageId: MessageId.make(id),
                threadId,
                ...(failedRun.taskRole === undefined ? {} : { taskRole: failedRun.taskRole }),
                ...(failure.class === "usage_limit" ? { quotaFailoverOfRunId: failedRun.id } : {}),
                modelSelection: failedRun.modelSelection,
                text: "Rate limit lifted; continue the current turn.",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "agent",
                creationSource: "server",
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("quota-failover.burst-retry-failed", {
                    threadId,
                    runId: failedRun.id,
                    cause,
                  }),
                ),
              );
            return;
          }
        }

        // 2. Transient 5xx / 529 / timeout: feed half-open circuit breaker; retry in place while closed, failover when open.
        if (classification.kind === "transient_server_error") {
          settledHalfOpenProbe = true;
          const circuitStatus = yield* callQuotaMethod(
            () =>
              quotaRouting.recordTransientFailure({
                instanceId: failedRun.providerInstanceId,
                failedAtMs,
                startedAtMs,
                runId: failedRun.id,
              }),
            {
              state: "closed" as const,
              failureCount: 1,
              cooldownUntilMs: 0,
              halfOpenProbeInFlight: false,
            },
          );
          const canAttempt =
            shouldAttemptQuotaFailover({
              failedRun,
              failure,
              runs: projection.runs,
              thread: projection.thread,
              isBalanceRelay,
              autoFailoverEnabled,
            }) && !quotaThreadBlocked(projection, failedRun, nowMs);
          if (!canAttempt) return;
          if (circuitStatus.state === "closed") {
            const transientRetries = transientRetryCountByRootRun.get(rootRunId) ?? 0;
            if (
              transientRetries >= MAX_TRANSIENT_RETRIES_PER_RUN ||
              failedRun.outputSchema !== undefined
            ) {
              return;
            }
            const nextTransientRetry = incrementBoundedCounter(
              transientRetryCountByRootRun,
              rootRunId,
            );
            yield* Effect.sleep(`${1_500 * Math.max(1, circuitStatus.failureCount)} millis`);
            const latestProjection = yield* canStillResumeAfterSleep();
            if (latestProjection === null) return;
            const id = `transient-retry:${threadId}:${failedRun.id}:${nextTransientRetry}`;
            yield* orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(id),
                messageId: MessageId.make(id),
                threadId,
                ...(failedRun.taskRole === undefined ? {} : { taskRole: failedRun.taskRole }),
                modelSelection: failedRun.modelSelection,
                text: "Transient server error recovered; continue the current turn.",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "agent",
                creationSource: "server",
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("quota-failover.transient-retry-failed", {
                    threadId,
                    runId: failedRun.id,
                    cause,
                  }),
                ),
              );
            return;
          }
          // Circuit is now open: fall through to cross-account failover below.
        } else if (classification.kind === "auth_revoked") {
          // 3. Revoked/expired credentials cover all models on this account.
          yield* quotaRouting.recordFailure({
            instanceId: failedRun.providerInstanceId,
            model: failedRun.modelSelection.model,
            resetAt: null,
            failedAtMs,
            startedAtMs,
            accountWide: true,
            failureKind: "auth",
          });
        } else {
          // 4. Hard 5h / 7d usage limit or exhausted balance relay.
          yield* Effect.forkIn(passiveRefreshUsage(failedRun.providerInstanceId), workerScope);
          yield* quotaRouting.recordFailure({
            instanceId: failedRun.providerInstanceId,
            model: failedRun.modelSelection.model,
            resetAt: failure.class === "usage_limit" ? (failure.resetAt ?? null) : null,
            failedAtMs,
            startedAtMs,
            accountWide:
              classification.kind === "hard_quota_limit" ? classification.accountWide : false,
            failureKind: "quota",
          });
        }

        const canAttemptAutoFailover =
          shouldAttemptQuotaFailover({
            failedRun,
            failure,
            runs: projection.runs,
            thread: projection.thread,
            isBalanceRelay,
            autoFailoverEnabled,
          }) && !quotaThreadBlocked(projection, failedRun, nowMs);
        const { failoverHops, totalFailoverRuns, sameModelTriedInstanceIds, triedRouteKeys } =
          computeFailoverLineage(failedRun, projection.runs, {
            turnItems: projection.turnItems,
            nowMs,
          });
        const useQuotaFailoverLink =
          failure.class === "usage_limit" ||
          (isBalanceRelay && QuotaRoutingService.isRelayBalanceExhaustedFailure(failure));
        const nonQuotaHops = nonQuotaFailoverCountByThread.get(threadId) ?? 0;
        const canResumeFailedRun =
          canAttemptAutoFailover &&
          failoverHops < MAX_HOT_FAILOVER_HOPS &&
          totalFailoverRuns < MAX_TOTAL_FAILOVER_ATTEMPTS &&
          (useQuotaFailoverLink ||
            (nonQuotaHops < MAX_HOT_FAILOVER_HOPS && failedRun.outputSchema === undefined));

        const continuationText = buildQuotaContinuationPrompt({
          items: boundedTurnItems,
          reason: failure.message,
        });

        // Try opted-in reset-credit redemption even when auto-failover is off so exhausted pools recover;
        // only auto-dispatch a resume turn when auto-failover eligibility, thread state, and hop caps allow it.
        if (
          classification.kind === "hard_quota_limit" &&
          failure.class === "usage_limit" &&
          !isBalanceRelay &&
          Option.isSome(autoResetOption)
        ) {
          const redeemed = yield* autoResetOption.value
            .tryRedeemForFailure({
              instanceId: failedRun.providerInstanceId,
              failedAtMs,
            })
            .pipe(
              Effect.timeout("25 seconds"),
              Effect.orElseSucceed(() => ({ redeemed: false, quotaCleared: false })),
            );
          if (
            redeemed.redeemed &&
            redeemed.quotaCleared &&
            autoResumeEnabled &&
            canResumeFailedRun
          ) {
            const id = `limit-failover:${threadId}:${failedRun.id}:${failedRun.providerInstanceId}:redeem`;
            yield* orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(id),
                messageId: MessageId.make(id),
                threadId,
                quotaFailoverOfRunId: failedRun.id,
                modelSelection: failedRun.modelSelection,
                text: continuationText,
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

        // Natural 1-3s jitter before cross-account failover to avoid synchronized thundering herds.
        const jitterMs = computeNaturalFailoverJitterMs(threadId, failedRun.id);
        if (jitterMs > 0) {
          yield* Effect.sleep(`${jitterMs} millis`);
          const latestAfterJitter = yield* canStillResumeAfterSleep();
          if (latestAfterJitter === null) return;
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
              ...(failedRun.taskRole === undefined ? {} : { taskRole: failedRun.taskRole }),
              ...(useQuotaFailoverLink ? { quotaFailoverOfRunId: failedRun.id } : {}),
              modelSelection: target,
              text: continuationText,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(Effect.result);
          if (result._tag === "Success") {
            if (!useQuotaFailoverLink) {
              nonQuotaFailoverCountByThread.set(threadId, nonQuotaHops + 1);
            }
            return true;
          }
          yield* Effect.logWarning(eventName, {
            threadId,
            runId: failedRun.id,
            targetInstanceId: target.instanceId,
            targetModel: target.model,
            cause: result.failure,
          });
          return false;
        });

        const routeNowMs = DateTime.toEpochMillis(yield* DateTime.now);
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
            disallowedDrivers,
            allowBalanceRelay: settings.modelOrchestration.enabled,
            excludeInstanceIds: sameModelExcludedInstances,
            excludeAccountKeys: triedAccountKeys,
            excludeSameAccountAsInstanceId: failedRun.providerInstanceId,
            nowMs: routeNowMs,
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

        if (!settings.modelOrchestration.enabled || dispatchAttempts >= MAX_DISPATCH_ATTEMPTS)
          return;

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
              disallowedDrivers,
              allowBalanceRelay: true,
              excludeInstanceIds: rejectedForEntry,
              nowMs: routeNowMs,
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
      }).pipe(Effect.ensuring(releaseProbeIfUnsettled));
    });

    const scheduleForThread = Effect.fn("QuotaFailoverWorker.scheduleForThread")(function* <E>(
      threadId: ThreadId,
      runKey: string,
      task: Effect.Effect<void, E>,
    ) {
      if (inFlightTerminalRuns.has(runKey)) return;
      inFlightTerminalRuns.add(runKey);
      const lock = getThreadLock(threadId);
      yield* lock
        .withPermits(1)(task)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlightTerminalRuns.delete(runKey);
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("quota-failover.handler-failed", {
              threadId,
              cause,
            }),
          ),
          Effect.forkIn(workerScope),
        );
    });

    yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "run.created" || event.type === "run.updated"),
      Stream.runForEach((event) => {
        if (event.type !== "run.created" && event.type !== "run.updated") return Effect.void;
        const run = event.payload;
        if (run.status === "running") {
          return callQuotaMethod(
            () =>
              quotaRouting.registerActiveTurn({
                instanceId: run.providerInstanceId,
                runId: run.id,
              }),
            undefined,
          );
        }
        if (!TERMINAL_RUN_STATUSES.has(run.status)) return Effect.void;
        const release = callQuotaMethod(
          () =>
            quotaRouting.releaseActiveTurn({
              instanceId: run.providerInstanceId,
              runId: run.id,
            }),
          undefined,
        );
        if (run.status === "failed") {
          return release.pipe(
            Effect.andThen(
              scheduleForThread(
                event.threadId,
                `failed:${run.id}`,
                handleFailedRun(event.threadId, run.id, run.providerInstanceId),
              ),
            ),
          );
        }
        if (run.status === "completed") {
          const startedAtMs = run.startedAt
            ? DateTime.toEpochMillis(run.startedAt)
            : DateTime.toEpochMillis(run.requestedAt);
          return release.pipe(
            Effect.andThen(
              scheduleForThread(
                event.threadId,
                `completed:${run.id}`,
                handleCompletedRun(event.threadId, run.id, run.providerInstanceId, startedAtMs),
              ),
            ),
          );
        }
        // Cancelled / interrupted / rolled_back runs release any active half-open probe lease cleanly.
        return release.pipe(
          Effect.andThen(
            callQuotaMethod(
              () =>
                quotaRouting.releaseHalfOpenProbe({
                  instanceId: run.providerInstanceId,
                  runId: run.id,
                }),
              undefined,
            ),
          ),
        );
      }),
      Effect.forkScoped,
    );
  }),
);
