// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import {
  CheckpointScopeId,
  GitCommandError,
  isDelegatedAppThread,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  ProviderSessionId,
  StorageCleanupReportEntry,
} from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type {
  OrchestrationV2ThreadShell,
  ProjectId,
  ServerSettings,
  ServerSettingsError,
  TerminalSummary,
  WorktreeCleanupRules,
  StorageCleanupReport,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isSystemCreatedWorktreeBranch } from "@t3tools/shared/git";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { parse as parseYaml } from "yaml";

import { withUpdateAdmission } from "./cloud/updateAdmission.ts";
import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as MilestoneHub from "./milestones/MilestoneHub.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import { QUOTA_OFFLINE_GRACE_MS } from "./orchestration-v2/usageLimitRecovery.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import {
  managedWorktreesDirectories,
  resolveManagedWorktreesDirectories,
} from "./worktreesDirectory.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "./vcs/GitVcsDriverCore.ts";
import {
  findNearestLocalGitMetadata,
  isLinkedWorktree,
  removeLinkedWorktree,
} from "./vcs/worktreeRemoval.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import {
  allPathSpellings,
  allPathSpellingsWithLinks,
  canonicalizeExistingAncestor,
  expandSymlinkHops,
  resolveSafeLocalPath,
  withWorkspaceLease,
  withWorktreeRemoveReservation,
} from "./workspace/workspaceLease.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isNetworkPath } from "@t3tools/shared/path";

const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const decodeWorktreeLeftovers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ adminDir: Schema.String, entry: StorageCleanupReportEntry })),
  ),
);
// pnpm 11 writes this file as JSON, older versions as YAML.
const decodePnpmModulesManifest = Schema.decodeUnknownEffect(
  Schema.Struct({
    storeDir: Schema.String,
    virtualStoreDir: Schema.optional(Schema.String),
  }),
);

class PnpmModulesManifestParseError extends Schema.TaggedError<PnpmModulesManifestParseError>()(
  "PnpmModulesManifestParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not parse the pnpm modules manifest.";
  }
}

class WorktreeDirectoryReadError extends Schema.TaggedError<WorktreeDirectoryReadError>()(
  "WorktreeDirectoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read a worktree directory.";
  }
}

const DAY_MS = 86_400_000;
// Give settle scripts time to open terminals that protect the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;
// Worktree creation can precede its thread row, including review-guide checkouts.
const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;
// Reclaim idle Antigravity brain/*/scratch build/temp caches after 6 hours of inactivity.
const ANTIGRAVITY_SCRATCH_IDLE_MS = 6 * 60 * 60 * 1_000;
const ANTIGRAVITY_CONVERSATION_SUFFIXES = [
  ".db",
  ".db-wal",
  ".db-shm",
  ".db-journal",
  ".meta",
] as const;
const isSafeSingleSegment = (name: string) =>
  name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\");

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const REPORT_ENTRY_LIMIT = 200;
const isGitCommandError = Schema.is(GitCommandError);
const errorCode = (error: PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

function cleanupFailureReason(error: { readonly message: string }) {
  return isGitCommandError(error)
    ? `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`
    : (error.message.split(/\r?\n/)[0] ?? error.message);
}

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged ||
  rules.worktreeMaxCount !== null;

const TERMINAL_RECLAIM_STATUSES = new Set<OrchestrationV2ThreadShell["status"]>([
  "completed",
  "cancelled",
  "failed",
]);

/** Temporary workflow or delegated threads whose worktrees can be reclaimed on terminal state. */
export function storageCleanupTemporaryThread(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "id" | "workflowRun" | "lineage" | "delegatedFrom" | "branch" | "pinnedAt" | "settledOverride"
  >,
): boolean {
  if (thread.pinnedAt != null || thread.settledOverride === "active") return false;
  if (thread.workflowRun !== undefined || thread.id.startsWith("workflow:")) return true;
  return (
    isDelegatedAppThread(thread) &&
    (thread.delegatedFrom != null ||
      (thread.branch !== null && isSystemCreatedWorktreeBranch(thread.branch)))
  );
}

function anyWorktreePolicy(
  settings: ServerSettings,
  predicate: (rules: WorktreeCleanupRules) => boolean,
): boolean {
  return (
    predicate(resolveWorktreeCleanup(settings, null)) ||
    Object.keys(settings.projectSettingsOverrides).some((projectId) =>
      predicate(resolveWorktreeCleanup(settings, projectId as ProjectId)),
    )
  );
}

function sameProjectWorktreePolicies(left: ServerSettings, right: ServerSettings): boolean {
  return [
    ...new Set([
      ...Object.keys(left.projectSettingsOverrides),
      ...Object.keys(right.projectSettingsOverrides),
    ]),
  ].every((projectId) =>
    Equal.equals(
      left.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
      right.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
    ),
  );
}

type LimitRecoverySettings = Pick<
  ServerSettings,
  "autoResumeLimitedThreads" | "snoozeLimitedThreads"
>;

export function storageCleanupThreadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return thread.worktreePath !== null && threadIdle(thread, now, settings);
}

function threadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return (
    thread.activeRunId === null &&
    (thread.status === "idle" ||
      thread.status === "completed" ||
      thread.status === "interrupted" ||
      thread.status === "failed" ||
      thread.status === "cancelled" ||
      thread.status === "rolled_back") &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
    thread.pendingRuntimeRequest === null &&
    !threadHasQueuedTurnStart(thread, now) &&
    !heldForLimitRecovery(thread, now, settings)
  );
}

// A run held for its usage-limit reset has its work still ahead of it, and a
// fresh worktree would otherwise look unchanged and be removed before it runs.
function heldForLimitRecovery(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled"
  )
    return false;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  const recovery = thread.limitRecovery;
  if (recovery?.runId === thread.latestRunId && recovery.resetAt === thread.usageLimitResetAt)
    // An auto-resume holds until its continuation replaces the failed run.
    return recovery.autoResume || (recovery.snooze === true && resetMs > now);
  // The recovery worker arms this failure on a later tick; hold it until then.
  // Like the worker, skip a reset that had already passed when the run ended
  // or that is too overdue to arm.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) ||
    now - resetMs > QUOTA_OFFLINE_GRACE_MS
  )
    return false;
  return settings.autoResumeLimitedThreads || (settings.snoozeLimitedThreads && resetMs > now);
}

/** PR metadata refreshes must not reset the inactivity clock. */
export function storageCleanupActivityAt(thread: OrchestrationV2ThreadShell): number {
  return Math.max(
    ...[
      thread.createdAt,
      thread.latestUserMessageAt,
      thread.latestRunRequestedAt,
      thread.latestRunStartedAt,
      thread.latestRunCompletedAt,
    ].flatMap((value) => (value == null ? [] : [DateTime.toEpochMillis(value)])),
  );
}

/** Only a complete subagent or side chat chain within this worktree shares ownership. */
function worktreeOwner<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
  threads: ReadonlyArray<T>,
) {
  if (threads.length === 1) return threads[0];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tops = threads.filter((thread) => !byId.has(thread.lineage.parentThreadId!));
  if (tops.length !== 1) return undefined;
  const owner = tops[0]!;
  for (const thread of threads) {
    let current = thread;
    const seen = new Set<string>();
    while (current.id !== owner.id) {
      if (
        seen.has(current.id) ||
        (current.lineage.relationshipToParent !== "subagent" &&
          current.lineage.sideChat !== true) ||
        current.lineage.rootThreadId !== owner.lineage.rootThreadId
      )
        return undefined;
      seen.add(current.id);
      const parent = byId.get(current.lineage.parentThreadId!);
      if (parent === undefined) return undefined;
      current = parent;
    }
  }
  return owner;
}

function worktreeSettlementChain(
  thread: OrchestrationV2ThreadShell,
  byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  now: number,
  settings: LimitRecoverySettings,
) {
  const chain = [thread];
  let current = thread;
  while (current.settledAt === null) {
    if (
      current.lineage.relationshipToParent !== "subagent" ||
      current.settledOverride === "active" ||
      current.pinnedAt != null
    )
      return [];
    const parent = byId.get(current.lineage.parentThreadId!);
    if (
      parent === undefined ||
      chain.some((member) => member.id === parent.id) ||
      parent.projectId !== thread.projectId ||
      parent.lineage.rootThreadId !== thread.lineage.rootThreadId ||
      !threadIdle(parent, now, settings)
    )
      return [];
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** Squash/rebase merges require the merged PR to name this exact head commit. */
export function storageCleanupPullRequestMerged(
  pullRequest: Pick<
    GitManager.GitBranchPullRequest,
    "state" | "headRef" | "baseRef" | "headSha"
  > | null,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "merged" &&
    (worktree.integrated ||
      (pullRequest.headRef === worktree.branch &&
        pullRequest.baseRef === worktree.defaultBranch &&
        pullRequest.headSha === worktree.headSha))
  );
}

export class StorageCleanup extends Context.Service<
  StorageCleanup,
  {
    readonly runNow: Effect.Effect<StorageCleanupReport, ServerSettingsError>;
    readonly latestReport: Effect.Effect<StorageCleanupReport | null>;
    readonly reports: Stream.Stream<StorageCleanupReport | null>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/storageCleanup") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const milestoneHub = yield* Effect.serviceOption(MilestoneHub.MilestoneHub);
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const reconcileBranch = yield* WorktreeBranchSync.makeReconcile;
  const terminals = yield* TerminalManager.TerminalManager;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const liveTerminals = new Map<string, Map<string, TerminalSummary>>();
  const orphanSizes = new Map<string, number | null>();
  const noteTerminal = (terminal: TerminalSummary) => {
    const threadTerminals =
      liveTerminals.get(terminal.threadId) ?? new Map<string, TerminalSummary>();
    threadTerminals.set(terminal.terminalId, terminal);
    liveTerminals.set(terminal.threadId, threadTerminals);
  };

  const hostPlatform = yield* HostProcess.Platform;
  const isWindows = hostPlatform === "win32";
  const isDarwin = hostPlatform === "darwin";
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const inside = (root: string, target: string) => {
    const relative = path.relative(pathKey(root), pathKey(target));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  // macOS APFS clonefile shares blocks while keeping nlink === 1, so skip its virtual store
  // when it shares a device with the pnpm store. On Linux and Windows, hardlinks already have
  // nlink > 1 (excluded per file) while nlink === 1 copies are genuinely reclaimed on removal.
  const sharedPnpmVirtualStore = Effect.fnUntraced(
    function* (root: string) {
      if (!isDarwin) return null;
      const nodeModules = path.join(root, "node_modules");
      const text = yield* fs.readFileString(path.join(nodeModules, ".modules.yaml"));
      const manifest = yield* decodePnpmModulesManifest(
        yield* Effect.try({
          try: () => parseYaml(text),
          catch: (cause) => new PnpmModulesManifestParseError({ cause }),
        }),
      );
      // An agent can write this manifest, and statting a network path makes
      // Windows sign in to its host with the user's NTLM credentials.
      if (isNetworkPath(manifest.storeDir) || isNetworkPath(manifest.virtualStoreDir ?? "")) {
        return null;
      }
      const virtualStore = path.resolve(nodeModules, manifest.virtualStoreDir ?? ".pnpm");
      const [store, virtual] = yield* Effect.all([
        fs.stat(manifest.storeDir),
        fs.stat(virtualStore),
      ]);
      return store.dev === virtual.dev ? virtualStore : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const measureWorktree = Effect.fn("storageCleanup.measureWorktree")(
    function* (worktreePath: string, inspectRepositories: boolean | "plain-folder" = false) {
      const root = yield* fs.realPath(worktreePath);
      const skipped = yield* sharedPnpmVirtualStore(root);
      const incomplete = { bytes: null, reason: "worktree could not be fully inspected" };
      // A plain folder is not a checkout, so a repository at its root counts like one below it.
      const repositories = new Set(inspectRepositories === "plain-folder" ? [] : [pathKey(root)]);
      const moduleStores: string[] = [];
      if (inspectRepositories === true && (yield* fs.exists(path.join(root, ".gitmodules")))) {
        const submodules = yield* git.execute({
          operation: "StorageCleanup.nestedRepositories",
          cwd: root,
          args: [
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            'printf "%s\\0" "$toplevel/$sm_path"',
          ],
          maxOutputBytes: 64 * 1024,
        });
        if (submodules.stdoutTruncated || submodules.stderrTruncated) return incomplete;
        for (const submodule of submodules.stdout.split("\0").filter(Boolean)) {
          repositories.add(pathKey(path.resolve(submodule)));
          repositories.add(pathKey(path.resolve(submodule, ".git")));
          moduleStores.push(pathKey(path.resolve(submodule, ".git", "modules")));
        }
      }
      // Git status omits ignored repositories, and worktree remove deletes them.
      // Registered submodules have their own recursive safety checks.
      const isNestedRepository = (target: string, names: ReadonlyArray<string>) => {
        const key = pathKey(target);
        if (
          repositories.has(key) ||
          moduleStores.some((store) => key === store || inside(store, key))
        )
          return false;
        const markers = new Set(names.map((name) => name.toLowerCase()));
        return (
          markers.has(".git") ||
          (markers.has("head") && markers.has("objects") && markers.has("refs"))
        );
      };
      // A gitfile whose target is missing holds no repository data. An unreadable one counts.
      // Parsed and joined as Git does: only trailing CR/LF is stripped, and `..` is left to the
      // kernel so a symlinked parent resolves the same way.
      const isDanglingGitfile = Effect.fn("storageCleanup.isDanglingGitfile")(
        function* (directory: string, name: string) {
          const gitPath = path.join(directory, name);
          if ((yield* fs.lstat(gitPath)).type !== "File") return false;
          const contents = (yield* fs.readFileString(gitPath)).replace(/[\r\n]+$/u, "");
          if (!contents.startsWith("gitdir: ") || contents.length === 8) return false;
          const gitDir = contents.slice(8);
          // Statting a network path makes Windows sign in to its host with the user's credentials.
          if (isNetworkPath(gitDir)) return false;
          return !(yield* fs.exists(path.isAbsolute(gitDir) ? gitDir : `${directory}/${gitDir}`));
        },
        Effect.orElseSucceed(() => false),
      );
      const pending = [root];
      let entries = 1;
      let bytes = 0;
      while (pending.length > 0) {
        const inspected = yield* Effect.forEach(
          pending.splice(-8),
          // Untraced: this runs once per entry, and a worktree can hold millions.
          Effect.fnUntraced(function* (target) {
            const empty = { target, bytes: 0, names: [], children: [] };
            const inStore = skipped !== null && (target === skipped || inside(skipped, target));
            if (inStore && !inspectRepositories) return empty;
            const stat = yield* fs.lstat(target);
            if (stat.type === "SymbolicLink") return empty;
            if ((yield* fs.realPath(target)) !== target) return null;
            if (stat.type === "Directory") {
              if (!inStore) {
                const names = yield* fs.readDirectory(target);
                return { target, bytes: 0, names, children: names };
              }
              // The store is excluded from reclaimed bytes; only walk its directories.
              const dirents = yield* Effect.tryPromise({
                try: () => NodeFSP.readdir(target, { withFileTypes: true }),
                catch: (cause) => new WorktreeDirectoryReadError({ cause }),
              });
              return {
                target,
                bytes: 0,
                names: dirents.map((entry) => entry.name),
                children: dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
              };
            }
            // Removing a shared hardlink leaves its blocks allocated.
            if (stat.type !== "File" || Option.getOrElse(stat.nlink, () => 1n) !== 1n) return empty;
            const bytes = Option.match(stat.blocks, {
              onNone: () => Number(stat.size),
              onSome: (blocks) => Number(blocks * 512n),
            });
            return { ...empty, bytes };
          }),
          { concurrency: "unbounded" },
        );
        for (const result of inspected) {
          if (result === null) return incomplete;
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (isNestedRepository(result.target, names))
              return { bytes: null, reason: "contains a nested Git repository" };
          }
          bytes += result.bytes;
          entries += result.names.length;
          if (entries > 2_000_000) return incomplete;
          for (const name of result.children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return incomplete;
            pending.push(child);
          }
        }
      }
      return { bytes, reason: null };
    },
    // No time limit: the entry cap bounds the walk, and a removal that timed out would
    // repeat the whole walk on every sweep without ever deleting the worktree.
    Effect.orElseSucceed(() => ({ bytes: null, reason: "worktree could not be fully inspected" })),
  );
  // For walks under a workspace lease, which provider startup waits on, or repeated under one.
  const measureWorktreeBounded = (...args: Parameters<typeof measureWorktree>) =>
    measureWorktree(...args).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.succeed({ bytes: null, reason: "worktree could not be fully inspected" }),
      }),
    );

  // Large snapshots take seconds; use the reader worker instead of blocking the event loop.
  const readThreads = Effect.fn("StorageCleanup.readThreads")(function* () {
    const snapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
    const projects = yield* projectStore.listShells();
    return { projects, threads: [...snapshot.threads, ...snapshot.archivedThreads] };
  });

  const containsProjectRoot = Effect.fn("StorageCleanup.containsProjectRoot")(function* (
    worktreePaths: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
  ) {
    const contains = (projectPath: string) =>
      worktreePaths.some(
        (worktreePath) =>
          pathKey(projectPath) === pathKey(worktreePath) || inside(worktreePath, projectPath),
      );
    for (const project of projects) {
      if (isNetworkPath(project.workspaceRoot)) continue;
      const projectPath = path.resolve(project.workspaceRoot);
      const { spellings, traversedLinks } = yield* allPathSpellingsWithLinks(fs, path, projectPath);
      if ([...spellings, ...traversedLinks].some(contains)) return true;
    }
    return false;
  });

  const reportOrphanWorktrees = Effect.fn("StorageCleanup.reportOrphanWorktrees")(function* (
    roots: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    entries: StorageCleanupReportEntry[],
    scratchRoot: string | null,
    trigger: StorageCleanupReport["trigger"],
  ) {
    const rows = yield* sql<{ worktreePath: string }>`
      SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
    const referenced = new Set<string>();
    for (const row of rows) {
      if (isNetworkPath(row.worktreePath)) continue;
      const { spellings, traversedLinks } = yield* allPathSpellingsWithLinks(
        fs,
        path,
        row.worktreePath,
      );
      for (const spelling of [...spellings, ...traversedLinks]) {
        referenced.add(pathKey(spelling));
      }
      const canonicalSpelling = yield* canonicalizeExistingAncestor(
        fs,
        path,
        path.resolve(row.worktreePath),
      );
      referenced.add(pathKey(canonicalSpelling));
    }
    const referencedAncestors = new Set<string>();
    for (let ancestor of referenced) {
      while (roots.some((root) => inside(root, ancestor))) {
        ancestor = pathKey(path.dirname(ancestor));
        referencedAncestors.add(ancestor);
      }
    }
    const projectRoots: Array<string> = [];
    for (const project of projects) {
      if (isNetworkPath(project.workspaceRoot)) continue;
      const resolved = path.resolve(project.workspaceRoot);
      const expanded = yield* expandSymlinkHops(fs, path, resolved);
      if (expanded.hitNetworkPath || expanded.hitLoopOrLimit || isNetworkPath(expanded.resolved)) {
        continue;
      }
      const exists = yield* fs.exists(expanded.resolved).pipe(Effect.orElseSucceed(() => true));
      if (!exists) continue;
      const realPath = yield* fs
        .realPath(expanded.resolved)
        .pipe(Effect.orElseSucceed(() => expanded.resolved));
      if (isNetworkPath(realPath)) continue;
      projectRoots.push(resolved, realPath);
    }
    const inProject = (target: string, managedRoot: string) =>
      projectRoots.some(
        (root) =>
          !inside(root, managedRoot) && (pathKey(root) === pathKey(target) || inside(root, target)),
      );
    // The scratch root is itself a project, so its folders skip the project check.
    const directories = Effect.fnUntraced(function* (parent: string, managedRoot: string | null) {
      const skipped = (target: string) => managedRoot !== null && inProject(target, managedRoot);
      if (skipped(parent)) return [];
      const result: string[] = [];
      for (const name of yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []))) {
        const target = path.join(parent, name);
        if (!inside(parent, target) || skipped(target)) continue;
        const directory = yield* Effect.gen(function* () {
          if ((yield* fs.lstat(target)).type !== "Directory") return false;
          return pathKey(yield* fs.realPath(target)) === pathKey(target);
        }).pipe(Effect.orElseSucceed(() => false));
        if (directory) result.push(target);
      }
      return result;
    });
    const now = yield* Clock.currentTimeMillis;
    const reported = new Map<string, { path: string; reason: string }>();
    const report = Effect.fnUntraced(
      function* (worktreePath: string, scratch = false) {
        const key = pathKey(worktreePath);
        if (
          reported.has(key) ||
          referenced.has(key) ||
          referencedAncestors.has(key) ||
          projectRoots.some((root) => pathKey(root) === key || inside(worktreePath, root))
        )
          return;
        const modified = Option.getOrNull((yield* fs.stat(worktreePath)).mtime);
        if (modified !== null && modified.getTime() > now - ORPHAN_WORKTREE_GRACE_MS) return;
        const gitPath = path.join(worktreePath, ".git");
        const hasGitEntry = yield* fs.lstat(gitPath).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        const linked = hasGitEntry && (yield* isLinkedWorktree(worktreePath));
        reported.set(key, {
          path: worktreePath,
          reason: linked
            ? "No thread uses this worktree"
            : scratch
              ? "No thread uses this folder"
              : "No thread uses this folder, and it isn't a git worktree",
        });
      },
      Effect.orElseSucceed(() => undefined),
    );
    // Linked worktrees can sit deeper inside a plain folder, like <repository>/replay/<n>. Ask
    // the projects' Git for them rather than walking folders that may hold large non-git trees.
    let registered: ReadonlyArray<string> | undefined;
    const nestedWorktrees = Effect.fnUntraced(function* (folder: string, managedRoot: string) {
      const hasGitEntry = yield* fs.lstat(path.join(folder, ".git")).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (hasGitEntry) return [];
      registered ??= (yield* Effect.forEach(new Set(projectRoots), (root) =>
        git.listWorktreePaths(root).pipe(Effect.orElseSucceed((): string[] => [])),
      )).flat();
      // Locked registrations outlive their directory, whose path may since hold something else.
      // Normalize through realPath so registrations under symlinked parents (e.g. `.t3` -> `.zxcz`) match.
      const nested: Array<string> = [];
      for (const worktree of registered) {
        if (isNetworkPath(worktree)) continue;
        const resolved = yield* Effect.gen(function* () {
          if ((yield* fs.lstat(worktree)).type !== "Directory") return null;
          const realWorktree = yield* fs.realPath(worktree);
          const realParent = yield* fs.realPath(path.dirname(worktree));
          if (pathKey(realWorktree) !== pathKey(path.join(realParent, path.basename(worktree))))
            return null;
          if (!inside(folder, realWorktree) || inProject(realWorktree, managedRoot)) return null;
          return (yield* isLinkedWorktree(realWorktree)) ? realWorktree : null;
        }).pipe(Effect.orElseSucceed(() => null));
        if (resolved !== null) nested.push(resolved);
      }
      return nested;
    });
    for (const root of roots) {
      // Worktrees can be <root>/<repository>/<branch> or explicitly <root>/<name>.
      for (const projectDirectory of yield* directories(root, root)) {
        yield* Effect.gen(function* () {
          if (referenced.has(pathKey(projectDirectory))) return;
          const gitPath = path.join(projectDirectory, ".git");
          const hasGitEntry = yield* fs.lstat(gitPath).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (hasGitEntry) {
            if (yield* isLinkedWorktree(projectDirectory)) yield* report(projectDirectory);
            return;
          }
          for (const worktreePath of yield* directories(projectDirectory, root)) {
            const nested = yield* nestedWorktrees(worktreePath, root);
            for (const target of nested.length > 0 ? nested : [worktreePath]) yield* report(target);
          }
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    if (scratchRoot !== null)
      for (const folder of yield* directories(scratchRoot, null)) yield* report(folder, true);

    // Discovery runs git probes, so the measurement budget starts after it.
    const measurementDeadline = (yield* Clock.currentTimeMillis) + 30_000;
    // Give the first new folder a full walk so every sweep can make progress.
    let firstMeasurement = true;
    const refresh = trigger === "manual" ? [...orphanSizes] : [];
    for (const [key, { path }] of reported) {
      if (orphanSizes.has(key)) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (!firstMeasurement && remaining <= 0) break;
      const measured = yield* firstMeasurement
        ? measureWorktreeBounded(path).pipe(Effect.asSome)
        : measureWorktree(path).pipe(Effect.timeoutOption(remaining));
      firstMeasurement = false;
      if (Option.isSome(measured)) orphanSizes.set(key, measured.value.bytes);
    }
    for (const [key, bytes] of refresh) {
      const orphan = reported.get(key);
      if (orphan === undefined || bytes === null) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) break;
      const measured = yield* measureWorktree(orphan.path).pipe(Effect.timeoutOption(remaining));
      // A slow or failed refresh moves to the end too, so it cannot starve the next orphan.
      orphanSizes.delete(key);
      orphanSizes.set(key, Option.getOrUndefined(measured)?.bytes ?? bytes);
    }
    for (const [key, orphan] of reported) {
      entries.push({
        ...orphan,
        kind: "worktree",
        outcome: "kept",
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes: orphanSizes.get(key) ?? null,
        files: null,
      });
    }
    for (const key of orphanSizes.keys()) {
      if (!reported.has(key)) orphanSizes.delete(key);
    }
  });

  // Use two small Git reads: statusDetailsLocal also diffs and counts for every worktree.
  const branchChanged = Effect.fn("StorageCleanup.branchChanged")(function* (
    cwd: string,
    branch: string | null,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.branchChanged",
        command: "git",
        cwd,
        detail,
      });
    // Return null for missing/non-repository cwd; force untranslated git diagnostics for matching.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.branchChanged",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      if (isNonRepositoryGitStderr(result.stderr)) return null;
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    const index = yield* read(["rev-parse", "--git-path", "index"]);
    if (index === null) return true;
    if (yield* fs.exists(`${path.resolve(cwd, index.stdout.trim())}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (head.exitCode !== 0) {
      // A paused rebase, merge or bisect would lose its progress (and any autostash) on removal.
      const operations = yield* read([
        "rev-parse",
        "--git-path",
        "rebase-merge",
        "--git-path",
        "rebase-apply",
        "--git-path",
        "MERGE_HEAD",
        "--git-path",
        "MERGE_AUTOSTASH",
        "--git-path",
        "BISECT_LOG",
      ]);
      if (operations === null) return true;
      for (const state of operations.stdout.trim().split(/\r?\n/)) {
        if (yield* fs.exists(path.resolve(cwd, state))) return true;
      }
      const unreachable = yield* read([
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--branches",
        "--remotes",
      ]);
      return unreachable === null || unreachable.stdout.trim() !== "";
    }
    const ref = head.stdout.trim();
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length).trim() : null;
    return name !== branch;
  });

  // Nothing watches an idle worktree, so its threads still record the branch it left.
  // Record the checked-out one so the next sweep can apply the rules to it.
  const followBranch = Effect.fn("StorageCleanup.followBranch")(
    function* (worktreePath: string) {
      const cwd = yield* fs.realPath(worktreePath);
      yield* reconcileBranch({ cwd, refName: yield* gitWorkflow.currentBranch(cwd) });
    },
    (effect, worktreePath) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile worktree branch", { cwd: worktreePath, cause }),
        ),
      ),
  );

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
  ) {
    const inspect = (args: string[], stdin?: string) =>
      git.execute({
        operation: "StorageCleanup.hiddenTrackedChanges",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 1024 * 1024,
      });
    const sparse = yield* inspect([
      "config",
      "--type=bool",
      "--default=false",
      "core.sparseCheckout",
    ]);
    // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
    const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
    const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> =
      [];
    let overflow = false;
    yield* git.execute({
      operation: "StorageCleanup.hiddenTrackedChanges",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
            if (match === null || !hiddenTag.test(match[1]!) || match[2] === "160000") return;
            if (flagged.length < 10_000)
              flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = true;
          }),
      },
    });
    if (overflow) return "hidden tracked files exceed the inspection limit";
    const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
    // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
    // decode to text that is not the path on disk.
    const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
    if (unreadable !== undefined) return reason(unreadable.file);
    const onDisk = yield* Effect.forEach(
      flagged,
      (entry) => {
        const file = path.join(cwd, entry.file);
        return fs.readLink(file).pipe(
          Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
          Effect.catchIf(
            (error) => errorCode(error) === "EINVAL",
            () => fs.stat(file).pipe(Effect.map((info) => ({ ...entry, type: info.type }))),
          ),
          Effect.catchIf(
            (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
            () => Effect.succeed(null),
          ),
        );
      },
      { concurrency: 16 },
    );
    const files: Array<{ readonly id: string; readonly file: string }> = [];
    // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
    const linkFiles: typeof files = [];
    for (const entry of onDisk) {
      if (entry === null) continue;
      if (entry.type === "File") (entry.mode === "120000" ? linkFiles : files).push(entry);
      else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
      // Hashing a link's path would hash the file it points to.
      else if (
        (yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id
      )
        return reason(entry.file);
    }
    const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
      entries.length === 0
        ? Effect.succeed([])
        : inspect(
            ["hash-object", ...flags, "--stdin-paths"],
            entries.map(({ file }) => `${file}\n`).join(""),
          ).pipe(Effect.map((result) => result.stdout.split("\n")));
    const worktreeIds = yield* hashPaths(files, []);
    const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
    const changed =
      files.find(({ id }, i) => worktreeIds[i] !== id) ??
      linkFiles.find(({ id }, i) => linkIds[i] !== id);
    return changed === undefined ? null : reason(changed.file);
  });

  // A worktree can outlive its project moving to another clone. Git removes a
  // worktree through the repository that registered it, not through the
  // project's current checkout, so resolve the owning repository first.
  const worktreeRepository = Effect.fn("StorageCleanup.worktreeRepository")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "StorageCleanup.worktreeRepository",
      cwd: worktreePath,
      args: ["rev-parse", "--git-common-dir"],
    });
    const resolved = path.resolve(worktreePath, commonDir.stdout.trim());
    return path.basename(resolved) === ".git" ? path.dirname(resolved) : resolved;
  });

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    rules: WorktreeCleanupRules,
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        rules.worktreeKeepWhen === "tracked-changes"
          ? "--untracked-files=no"
          : "--untracked-files=all",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stdoutTruncated) return "local changes exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      count++;
      if (/^[RC]|^.[RC]/.test(records[i]!)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(cwd);
    if (hidden !== null) return hidden;
    if (rules.worktreeKeepWhen !== "any-local-files") return null;
    const ignored = yield* git.execute({
      operation: "StorageCleanup.ignoredFiles",
      cwd,
      args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (ignored.stdoutTruncated) return "ignored files exceed the inspection limit";
    const file = ignored.stdout
      .split("\0")
      .find((entry) => entry !== "" && !/(^|\/)node_modules\/$/.test(entry));
    return file === undefined ? null : `has ignored files (${file})`;
  });

  const submoduleRemoval = Effect.fn("StorageCleanup.submoduleRemoval")(
    function* (cwd: string, rules: WorktreeCleanupRules) {
      const inspect = (args: string[], maxOutputBytes = 64 * 1024) =>
        git.execute({
          operation: "StorageCleanup.submodules",
          cwd,
          args,
          maxOutputBytes,
        });
      const admin = yield* inspect(["rev-parse", "--absolute-git-dir"]);
      if (admin.stdoutTruncated || admin.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const modules = path.join(admin.stdout.replace(/\n$/, ""), "modules");
      const stored = yield* fs.exists(modules);
      if (!stored && !(yield* fs.exists(path.join(cwd, ".gitmodules"))))
        return { force: false, reason: null };
      const populated = yield* inspect([
        "submodule",
        "foreach",
        "--recursive",
        "--quiet",
        'printf "%s\\0" "$toplevel/$sm_path"',
      ]);
      if (populated.stdoutTruncated || populated.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const paths = populated.stdout.split("\0").filter(Boolean);
      const pending = [modules];
      for (const submodule of paths) {
        const directory = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (directory.stdoutTruncated || directory.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        pending.push(directory.stdout.replace(/\n$/, ""));
      }
      const visited = new Set<string>();
      while (pending.length > 0) {
        const directory = pending.pop()!;
        if (!(yield* fs.exists(directory))) continue;
        const canonical = yield* fs.realPath(directory);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        if (visited.size > 10_000)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        if ((yield* fs.stat(directory)).type !== "Directory")
          return { force: false, reason: "submodule repository could not be inspected" };
        if (yield* fs.exists(path.join(directory, "HEAD"))) {
          const unpushed = yield* inspect([
            "--git-dir",
            directory,
            "--work-tree",
            cwd,
            "rev-list",
            "--max-count=1",
            "HEAD",
            // Checkpoint refs hold workspace snapshots, not commits a user could lose.
            "--exclude=refs/t3/*",
            "--all",
            "--reflog",
            "--not",
            "--remotes",
          ]);
          if (unpushed.stdoutTruncated || unpushed.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          if (unpushed.stdout.trim() !== "")
            return { force: false, reason: "submodule has commits not on a remote-tracking ref" };
          pending.push(path.join(directory, "modules"));
        } else {
          for (const name of yield* fs.readDirectory(directory))
            pending.push(path.join(directory, name));
        }
      }
      // Check files after walking stored history to shorten the gap before forced removal.
      for (const submodule of paths) {
        const changes = yield* localChangesReason(submodule, rules);
        if (changes !== null) return { force: false, reason: `submodule ${changes}` };
      }
      const force = stored || paths.length > 0;
      if (force && rules.worktreeKeepWhen !== "tracked-changes") {
        const root = yield* fs.realPath(cwd);
        // Git status and foreach omit files inside deinitialized gitlink directories.
        const populatedPaths = new Set(paths.map(pathKey));
        const unchecked: string[] = [];
        for (const repository of [root, ...paths]) {
          const index = yield* inspect(
            ["-C", repository, "ls-files", "--stage", "-z"],
            16 * 1024 * 1024,
          );
          if (index.stdoutTruncated || index.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          for (const entry of index.stdout.split("\0")) {
            if (!entry.startsWith("160000 ")) continue;
            const submodule = path.resolve(repository, entry.slice(entry.indexOf("\t") + 1));
            if (!inside(root, submodule))
              return { force: false, reason: "submodules could not be inspected" };
            if (!populatedPaths.has(pathKey(submodule)) && (yield* fs.exists(submodule)))
              unchecked.push(submodule);
          }
        }
        let inspected = unchecked.length;
        while (unchecked.length > 0) {
          if (inspected > 10_000)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          const target = unchecked.pop()!;
          if (
            (yield* fs.realPath(target)) !== path.resolve(target) ||
            (yield* fs.stat(target)).type !== "Directory"
          )
            return { force: false, reason: "submodule has local files" };
          if (path.basename(target) === "node_modules") continue;
          const names = yield* fs.readDirectory(target);
          inspected += names.length;
          for (const name of names) unchecked.push(path.join(target, name));
        }
      }
      return { force, reason: null };
    },
    Effect.orElseSucceed(() => ({ force: false, reason: "submodules could not be inspected" })),
  );

  const cleanupGit = Effect.fn("StorageCleanup.cleanupGit")(function* (
    cwd: string,
    args: string[],
    command: string,
  ) {
    const result = yield* git.execute({
      operation: "StorageCleanup.cleanupGit",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: 300_000,
    });
    if (result.exitCode !== 0)
      return yield* new GitCommandError({
        operation: "StorageCleanup.cleanupGit",
        command,
        cwd,
        detail: result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      });
  });

  // Git deletes a checkout before its metadata under `<repository>/.git/worktrees`. When the
  // metadata then cannot be deleted, no checkout is left for a sweep to find and Git may no longer
  // list the worktree, so the leftover is written down here and retried until it is gone.
  const leftoversPath = path.join(config.stateDir, "storage-cleanup-leftovers.json");
  // Only a missing file is empty: an unreadable one may hold records a write would replace.
  const readLeftovers = fs.readFileString(leftoversPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeWorktreeLeftovers),
  );
  const writeLeftovers = (
    leftovers: ReadonlyArray<{
      readonly adminDir: string;
      readonly entry: StorageCleanupReportEntry;
    }>,
  ) =>
    leftovers.length === 0
      ? fs.remove(leftoversPath, { force: true })
      : writeFileStringAtomically({
          filePath: leftoversPath,
          contents: `${JSON.stringify(leftovers, null, 2)}\n`,
        });
  const worktreeAdminDir = Effect.fn("StorageCleanup.worktreeAdminDir")(function* (
    worktreePath: string,
  ) {
    const gitDir = yield* git.execute({
      operation: "StorageCleanup.worktreeAdminDir",
      cwd: worktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
    });
    return gitDir.stdout.trim();
  });
  const noteLeftover = Effect.fn("StorageCleanup.noteLeftover")(
    function* (adminDir: string, entry: StorageCleanupReportEntry) {
      if (entry.path === null || path.basename(path.dirname(adminDir)) !== "worktrees") return;
      // A removal Git refused keeps its checkout, and the next sweep looks at it again.
      if (yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true))) return;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) return;
      const others = (yield* readLeftovers).filter((leftover) => leftover.adminDir !== adminDir);
      yield* writeLeftovers([...others, { adminDir, entry }]);
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not record leftover git metadata", { error }),
    ),
  );
  const removeLeftover = Effect.fn("StorageCleanup.removeLeftover")(function* (adminDir: string) {
    // Pruning by hand frees the name, and a worktree recreated since may have taken it.
    const gitFile = yield* fs.readFileString(path.join(adminDir, "gitdir")).pipe(
      Effect.map((gitdir) => path.resolve(adminDir, gitdir.trim())),
      Effect.option,
    );
    if (Option.isSome(gitFile) && (yield* fs.exists(gitFile.value))) {
      const current = yield* worktreeAdminDir(path.dirname(gitFile.value));
      if ((yield* fs.realPath(current)) === (yield* fs.realPath(adminDir))) return false;
    }
    yield* fs.remove(adminDir, { recursive: true });
    return true;
  });
  const retryLeftovers = Effect.fn("StorageCleanup.retryLeftovers")(function* (
    entries: StorageCleanupReportEntry[],
  ) {
    const leftovers = yield* readLeftovers;
    const remaining: Array<(typeof leftovers)[number]> = [];
    for (const leftover of leftovers) {
      const { adminDir, entry } = leftover;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) continue;
      const failure = yield* removeLeftover(adminDir).pipe(
        Effect.map((removed) => {
          if (removed)
            entries.push({
              ...entry,
              outcome: "removed",
              reason: "Deleted git metadata an earlier cleanup left behind",
            });
          return null;
        }),
        Effect.catch((error) => Effect.succeed(error)),
      );
      if (failure === null) continue;
      remaining.push(leftover);
      entries.push({
        ...entry,
        outcome: "failed",
        reason: `Git metadata at ${adminDir} could not be deleted: ${cleanupFailureReason(failure)}`,
      });
      yield* Effect.logWarning("storage cleanup failed for leftover git metadata", {
        threadId: entry.threadId,
        error: failure,
      });
    }
    if (remaining.length !== leftovers.length)
      yield* writeLeftovers(remaining).pipe(
        Effect.catch((error) =>
          Effect.logWarning("storage cleanup could not update leftover git metadata", { error }),
        ),
      );
  });

  const cleanWorktrees = Effect.fn("StorageCleanup.cleanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: StorageCleanupReportEntry[],
    trigger: StorageCleanupReport["trigger"],
  ) {
    if (!anyWorktreePolicy(serverSettings, worktreeCleanupEnabled))
      return {
        deletedWaiting: false,
        keptDeleted: [] as ReadonlyArray<string>,
        terminalWaiting: false,
        keptTerminal: [] as ReadonlyArray<string>,
      };
    let deletedWaiting = false;
    const keptDeleted: string[] = [];
    let terminalWaiting = false;
    const keptTerminal: string[] = [];
    const prunedRepositories = new Set<string>();
    const pruneRepositoryWorktrees = Effect.fn("StorageCleanup.pruneRepositoryWorktrees")(
      function* (repository: string) {
        if (isNetworkPath(repository)) return;
        const repoKey = pathKey(
          yield* fs.realPath(repository).pipe(Effect.orElseSucceed(() => path.resolve(repository))),
        );
        if (prunedRepositories.has(repoKey)) return;
        prunedRepositories.add(repoKey);
        yield* git
          .pruneWorktrees({ cwd: repository })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("storage cleanup failed to prune worktrees", { repository, error }),
            ),
          );
      },
    );
    // A git worktree's dev home is seeded from real data, so its threads and any
    // copied settings can point at the developer's real worktrees.
    const resolvedBaseDir = yield* fs
      .realPath(config.baseDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(config.baseDir)));
    const worktreeHome = yield* resolveWorktreeT3Home(config.baseDir);
    const resolvedWorktreeHome =
      worktreeHome === undefined
        ? undefined
        : yield* fs
            .realPath(worktreeHome)
            .pipe(Effect.orElseSucceed(() => path.resolve(worktreeHome)));
    const isWorktreeDevHome =
      resolvedWorktreeHome !== undefined &&
      pathKey(resolvedWorktreeHome) === pathKey(resolvedBaseDir);
    const roots = yield* resolveManagedWorktreesDirectories({
      fileSystem: fs,
      path,
      directories: isWorktreeDevHome
        ? [config.worktreesDir]
        : managedWorktreesDirectories(
            serverSettings,
            config.worktreesDir,
            path,
            yield* HostProcess.HomeDirectory,
          ),
      foldCase: isWindows,
    });
    const scratchRoot = yield* fs
      .realPath(scratchFolderRoot(config.baseDir, path))
      .pipe(Effect.orElseSucceed(() => null));
    // Nothing can bring a scratch folder's files back, so these hold whatever the retention says.
    const scratchKeepReason = Effect.fn("StorageCleanup.scratchKeepReason")(function* (
      folder: string,
      threadIds: ReadonlyArray<string>,
      rules: WorktreeCleanupRules,
    ) {
      const realParent = yield* fs.realPath(path.dirname(folder));
      if ((yield* fs.realPath(folder)) !== path.join(realParent, path.basename(folder)))
        return "folder is a symbolic link";
      // Every file here is untracked, and only "tracked-changes" lets cleanup delete those.
      if (rules.worktreeKeepWhen !== "tracked-changes") {
        const file = (yield* fs.readDirectory(folder)).find((name) => name !== "node_modules");
        if (file !== undefined) return `has local files (${file})`;
      }
      // Each run of a scheduled task works on what its earlier runs left in the folder.
      const scheduled = yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM scheduled_tasks
        WHERE enabled = 1 AND thread_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      if (scheduled.some((task) => threadIds.includes(task.threadId)))
        return "thread has a scheduled task";
      return null;
    });
    const worktreePathReason = Effect.fn("StorageCleanup.worktreePathReason")(function* (
      worktreePath: string,
    ) {
      // Allow symlinked parents, never a symlinked worktree directory.
      const realPath = yield* fs.realPath(worktreePath);
      const realParent = yield* fs.realPath(path.dirname(worktreePath));
      if (realPath !== path.join(realParent, path.basename(worktreePath)))
        return "worktree is a symbolic link";
      if (!roots.some((root) => inside(root, realPath)))
        return "outside the managed worktree folder";
      const linked = yield* isLinkedWorktree(worktreePath);
      if (!linked) return "not a linked worktree";
      return null;
    });
    // The checks a single worktree passes before removal, for one checkout of a task folder.
    const inspectCheckout = Effect.fn("StorageCleanup.inspectCheckout")(
      function* (
        checkoutPath: string,
        branch: string | null,
        rules: WorktreeCleanupRules,
        settingsChanged: Effect.Effect<boolean, ServerSettingsError>,
      ) {
        const reason =
          (yield* worktreePathReason(checkoutPath)) ??
          ((yield* branchChanged(checkoutPath, branch)) ? "repository or branch changed" : null) ??
          (yield* localChangesReason(checkoutPath, rules));
        if (reason !== null) return { keep: reason, force: false, bytes: null };
        const { bytes, reason: measureReason } = yield* measureWorktreeBounded(checkoutPath, true);
        if (measureReason !== null) return { keep: measureReason, force: false, bytes };
        // Measuring takes time, and what follows deletes ignored files under these rules.
        if (yield* settingsChanged)
          return { keep: "settings changed since check", force: false, bytes };
        // Before anything is deleted: a submodule may be the reason this checkout stays whole.
        const submodules = yield* submoduleRemoval(checkoutPath, rules);
        if (submodules.reason !== null)
          return { keep: submodules.reason, force: submodules.force, bytes };
        if (rules.worktreeKeepWhen === "tracked-changes" && !submodules.force)
          yield* cleanupGit(checkoutPath, ["clean", "-ffdx"], "git clean");
        return {
          keep:
            submodules.reason ??
            (submodules.force ? yield* localChangesReason(checkoutPath, rules) : null),
          force: submodules.force,
          bytes,
        };
      },
      Effect.catch((error) =>
        Effect.succeed({ keep: cleanupFailureReason(error), force: false, bytes: null }),
      ),
    );
    const deletedRows = yield* sql<{ payload_json: string; workspaceRoot: string }>`
          SELECT t.payload_json, p.workspace_root AS "workspaceRoot"
          FROM orchestration_v2_projection_threads t
            INDEXED BY orchestration_v2_projection_threads_deleted_idx
          JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
    const deletedThreads = (yield* Effect.forEach(deletedRows, (row) =>
      decodeCleanupThread(row.payload_json).pipe(
        Effect.map((thread) => ({ ...thread, workspaceRoot: row.workspaceRoot })),
      ),
    )).filter((thread) => thread.worktreePath !== null);
    const snapshot = yield* readThreads();
    const threadsById = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    const activeWorkflowRuns = snapshot.threads.some((thread) => thread.workflowRun !== undefined)
      ? new Set(
          (yield* sql<{ runId: string }>`
            SELECT run_id AS "runId" FROM workflow_runs WHERE ended_at IS NULL
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.orElseSucceed((): ReadonlyArray<{ runId: string }> => []),
          )).map((row) => row.runId),
        )
      : new Set<string>();
    const isDetachedHead = Effect.fn("StorageCleanup.isDetachedHead")(
      function* (cwd: string) {
        const head = yield* git.execute({
          operation: "StorageCleanup.isDetachedHead",
          cwd,
          args: ["symbolic-ref", "--quiet", "HEAD"],
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        });
        return head.exitCode === 1;
      },
      Effect.orElseSucceed(() => false),
    );
    // Failures are cached too, so one broken repository costs one fetch per sweep.
    const refreshedDefaultRefs = new Map<string, Map<string, Exit.Exit<void, GitCommandError>>>();
    const defaultBranches = new Map<string, string | null>();
    // Threads may store one checkout through different symlinked spellings; compare real paths.
    // Keys are only compared, never opened, so they take pathKey's Windows case folding.
    const canonicalPaths = new Map<string, string>();
    const canonical = Effect.fnUntraced(function* (target: string) {
      if (isNetworkPath(target)) return pathKey(target);
      const resolved = path.resolve(target);
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const realPath = yield* canonicalizeExistingAncestor(fs, path, resolved);
      const key = pathKey(realPath);
      canonicalPaths.set(resolved, key);
      return key;
    });
    const deleteTemporaryBranchIfSafe = Effect.fn("StorageCleanup.deleteTemporaryBranchIfSafe")(
      function* (input: {
        readonly repository: string;
        readonly branch: string | null;
        readonly alreadyMerged: boolean;
        readonly pullRequest: GitManager.GitBranchPullRequest | null | undefined;
        readonly excludedThreadIds: ReadonlySet<ThreadId>;
      }) {
        const { repository, branch, excludedThreadIds } = input;
        if (branch === null || !isSystemCreatedWorktreeBranch(branch)) return false;
        const repoKey = yield* canonical(repository);
        for (const live of snapshot.threads) {
          if (excludedThreadIds.has(live.id) || live.branch !== branch) continue;
          const liveProject = snapshot.projects.find((entry) => entry.id === live.projectId);
          if (
            liveProject !== undefined &&
            (yield* canonical(liveProject.workspaceRoot)) === repoKey
          ) {
            return false;
          }
        }
        const refName = `refs/heads/${branch}`;
        const branchRef = yield* git.execute({
          operation: "StorageCleanup.temporaryBranchTip",
          cwd: repository,
          args: ["rev-parse", "--verify", "--quiet", refName],
          allowNonZeroExit: true,
        });
        if (branchRef.exitCode !== 0) return false;
        const branchSha = branchRef.stdout.trim();
        if (!/^[0-9a-f]{40,64}$/i.test(branchSha)) return false;

        let safeToDelete = input.alreadyMerged;
        if (!safeToDelete) {
          const remotes = yield* git.execute({
            operation: "StorageCleanup.listRemotes",
            cwd: repository,
            args: ["remote"],
            allowNonZeroExit: true,
          });
          const remote =
            remotes.exitCode !== 0 || remotes.stdout.trim() === ""
              ? null
              : yield* git
                  .resolvePrimaryRemoteName(repository)
                  .pipe(Effect.orElseSucceed(() => null));
          let defaultBranch: string | null = null;
          let defaultRef: string | null = null;
          if (remote === null) {
            const projectHead = yield* git.execute({
              operation: "StorageCleanup.resolveProjectBranch",
              cwd: repository,
              args: ["symbolic-ref", "--quiet", "HEAD"],
              allowNonZeroExit: true,
            });
            if (projectHead.exitCode === 0) {
              defaultRef = projectHead.stdout.trim();
              defaultBranch = defaultRef.startsWith("refs/heads/")
                ? defaultRef.slice("refs/heads/".length)
                : null;
            }
          } else {
            const repositoryCwd = path.resolve(repository);
            const defaultBranchKey = `${repositoryCwd}\0${remote}`;
            let cached = defaultBranches.get(defaultBranchKey);
            if (cached === undefined) {
              cached = yield* git
                .resolveDefaultBranchName(repositoryCwd, remote)
                .pipe(Effect.orElseSucceed(() => null));
              if (cached === null) {
                cached = yield* git
                  .execute({
                    operation: "StorageCleanup.resolveDefaultBranch",
                    cwd: repositoryCwd,
                    args: ["ls-remote", "--symref", "--", remote, "HEAD"],
                    timeoutMs: 20_000,
                  })
                  .pipe(
                    Effect.map(
                      (result) =>
                        /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
                    ),
                    Effect.orElseSucceed(() => null),
                  );
              }
              defaultBranches.set(defaultBranchKey, cached);
            }
            defaultBranch = cached;
            if (defaultBranch !== null) {
              defaultRef = `refs/remotes/${remote}/${defaultBranch}`;
              const refreshed =
                refreshedDefaultRefs.get(repositoryCwd) ??
                new Map<string, Exit.Exit<void, GitCommandError>>();
              if (!refreshed.has(defaultRef)) {
                const refresh = yield* Effect.exit(
                  git.fetchRemoteTrackingBranch({
                    cwd: repositoryCwd,
                    remoteName: remote,
                    remoteBranch: defaultBranch,
                  }),
                );
                refreshed.set(defaultRef, refresh);
                refreshedDefaultRefs.set(repositoryCwd, refreshed);
              }
            }
          }
          if (defaultBranch === branch) return false;
          let integrated = false;
          if (defaultRef !== null) {
            const base = yield* git
              .resolveCommit({ cwd: repository, revision: defaultRef })
              .pipe(Effect.orElseSucceed(() => null));
            if (base !== null) {
              const ancestor = yield* git.execute({
                operation: "StorageCleanup.temporaryBranchIntegrated",
                cwd: repository,
                args: ["merge-base", "--is-ancestor", branchSha, base.commitSha],
                allowNonZeroExit: true,
              });
              integrated = ancestor.exitCode === 0;
            }
          }
          if (integrated) {
            safeToDelete = true;
          } else if (remote !== null && defaultBranch !== null) {
            const pullRequest =
              input.pullRequest !== undefined
                ? input.pullRequest
                : yield* gitManager
                    .branchPullRequest(
                      { cwd: repository, branch },
                      { refresh: true, includeHeadRepository: true },
                    )
                    .pipe(Effect.orElseSucceed(() => null));
            safeToDelete = storageCleanupPullRequestMerged(pullRequest, {
              branch,
              defaultBranch,
              headSha: branchSha,
              integrated: false,
            });
          }
        }
        if (!safeToDelete) return false;
        const currentTip = yield* git.execute({
          operation: "StorageCleanup.temporaryBranchTip",
          cwd: repository,
          args: ["rev-parse", "--verify", "--quiet", refName],
          allowNonZeroExit: true,
        });
        if (currentTip.exitCode !== 0 || currentTip.stdout.trim() !== branchSha) return false;
        const deletedBranch = yield* git.execute({
          operation: "StorageCleanup.deleteTemporaryBranch",
          cwd: repository,
          args: ["branch", "-D", "--", branch],
          allowNonZeroExit: true,
        });
        if (deletedBranch.exitCode !== 0) return false;
        yield* Effect.logInfo("storage cleanup removed temporary branch", { repository, branch });
        return true;
      },
      Effect.orElseSucceed(() => false),
    );
    const survivingByProject = new Map<ProjectId, number>();
    const capCandidates: Array<{
      readonly projectId: ProjectId;
      readonly entryIndex: number;
      readonly activityAt: number;
      readonly prioritized: boolean;
      readonly evict: (maxCount: number) => Effect.Effect<boolean>;
    }> = [];
    // A cwd in a deleted folder cannot be resolved, so stored spellings are compared too.
    const occupies = Effect.fnUntraced(function* (
      worktreePaths: ReadonlyArray<string>,
      target: string,
    ) {
      if (isNetworkPath(target)) return false;
      const { spellings, traversedLinks } = yield* allPathSpellingsWithLinks(fs, path, target);
      const targets = [...spellings, ...traversedLinks];
      return worktreePaths.some((worktree) =>
        targets.some((cwd) => pathKey(cwd) === pathKey(worktree) || inside(worktree, cwd)),
      );
    });
    const hasTerminal = Effect.fnUntraced(function* (worktreePaths: ReadonlyArray<string>) {
      for (const terminal of [...liveTerminals.values()].flatMap((entries) => [
        ...entries.values(),
      ])) {
        if (terminal.status !== "starting" && terminal.status !== "running") continue;
        if (
          (terminal.worktreePath !== null &&
            (yield* occupies(worktreePaths, terminal.worktreePath))) ||
          (yield* occupies(worktreePaths, terminal.cwd))
        )
          return true;
      }
      return false;
    });
    const liveThreads = snapshot.threads.filter((thread) => thread.worktreePath !== null);
    const liveKeys = yield* Effect.forEach(liveThreads, (thread) =>
      canonical(thread.worktreePath!),
    );
    const liveIndicesByAncestor = new Map<string, Set<number>>();
    const indexLiveAncestors = (index: number, spelling: string) => {
      if (isNetworkPath(spelling)) return;
      let current = pathKey(spelling);
      while (true) {
        let set = liveIndicesByAncestor.get(current);
        if (set === undefined) {
          set = new Set<number>();
          liveIndicesByAncestor.set(current, set);
        }
        set.add(index);
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    };
    for (let index = 0; index < liveThreads.length; index++) {
      const { spellings, traversedLinks } = yield* allPathSpellingsWithLinks(
        fs,
        path,
        liveThreads[index]!.worktreePath!,
      );
      for (const spelling of [...spellings, ...traversedLinks]) {
        indexLiveAncestors(index, spelling);
      }
      indexLiveAncestors(index, liveKeys[index]!);
    }
    const groups = Map.groupBy(liveThreads, (_thread, index) => liveKeys[index]!);
    const deletedKeys = yield* Effect.forEach(deletedThreads, (thread) =>
      canonical(thread.worktreePath!),
    );
    const deletedByPath = Map.groupBy(deletedThreads, (_thread, index) => deletedKeys[index]!);
    const candidates = [
      ...[...groups].map(
        ([worktreeKey, group]) =>
          // A deleted thread still owns the worktree its remaining subagents share,
          // but only deletion cleanup acts on it; otherwise the live rules apply.
          deletedByPath
            .get(worktreeKey)
            ?.find(
              (deleted) =>
                resolveWorktreeCleanup(serverSettings, deleted.projectId).worktreeOnDelete &&
                worktreeOwner([deleted, ...group]) === deleted,
            ) ??
          worktreeOwner(group) ??
          group[0]!,
      ),
      ...deletedThreads.filter((_thread, index) => !groups.has(deletedKeys[index]!)),
    ];
    for (const thread of candidates) {
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      if (!worktreeCleanupEnabled(settings)) continue;
      if (isNetworkPath(thread.worktreePath!)) continue;
      const worktreePath = path.resolve(thread.worktreePath!);
      const worktreeKey = yield* canonical(worktreePath);
      const worktreePaths = [worktreePath, worktreeKey];
      const group = groups.get(worktreeKey) ?? [];
      // No project threads have no branch; their folders sit directly in the scratch root.
      const scratch =
        thread.branch === null &&
        scratchRoot !== null &&
        pathKey(path.dirname(worktreeKey)) === pathKey(scratchRoot);
      const activityAt = Math.max(...group.map(storageCleanupActivityAt));
      const deleted = "workspaceRoot" in thread;
      const settlementChain = deleted
        ? []
        : worktreeSettlementChain(thread, threadsById, now, serverSettings);
      const settledThread = settlementChain.at(-1);
      const members = deleted ? [thread, ...group] : group;
      const project = deleted
        ? { workspaceRoot: thread.workspaceRoot }
        : snapshot.projects.find((entry) => entry.id === thread.projectId);
      const entry: StorageCleanupReportEntry = {
        kind: "worktree",
        outcome: "kept",
        reason: "",
        path: worktreePath,
        projectPath: project?.workspaceRoot ?? null,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      const isActiveWorkflowRun =
        thread.workflowRun !== undefined && activeWorkflowRuns.has(thread.workflowRun.runId);
      const terminalTemporary =
        !deleted &&
        !isActiveWorkflowRun &&
        storageCleanupTemporaryThread(thread) &&
        TERMINAL_RECLAIM_STATUSES.has(thread.status);
      const canCapEvict =
        !deleted &&
        settings.worktreeMaxCount !== null &&
        thread.pinnedAt == null &&
        thread.settledOverride !== "active" &&
        !isActiveWorkflowRun;
      const keep = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) keptDeleted.push(worktreePath, worktreeKey);
        if (terminalTemporary) keptTerminal.push(worktreePath, worktreeKey);
        entries.push({ ...entry, reason: sentence(reason) });
        return entries.length - 1;
      };
      // Reasons a provider session stop or finished deletion work can clear.
      const waitForStop = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) deletedWaiting = true;
        if (terminalTemporary) terminalWaiting = true;
        return reason;
      };
      let worktreeExists = false;
      let removedWorktree = false;
      yield* Effect.gen(function* () {
        const taskFolder = yield* taskFolders.find(worktreePath);
        // Terminals, sessions and project folders anywhere in a task folder protect all of it.
        const guardedPath = taskFolder?.root ?? worktreePath;
        if (isNetworkPath(guardedPath)) return;
        const expandedGuarded = yield* expandSymlinkHops(fs, path, guardedPath);
        if (
          expandedGuarded.hitNetworkPath ||
          expandedGuarded.hitLoopOrLimit ||
          isNetworkPath(expandedGuarded.resolved)
        ) {
          return;
        }
        const guardedPaths = yield* allPathSpellings(fs, path, guardedPath);
        const exists = yield* fs.exists(expandedGuarded.resolved).pipe(
          // A stored path under a regular file cannot exist, but access() fails with ENOTDIR.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.succeed(false),
          ),
        );
        if (!exists) return;
        worktreeExists = true;
        if (deleted && !settings.worktreeOnDelete) return keep("no rules apply");
        // Threads bound to another checkout or a subdirectory inside the removed folder share it.
        const elsewhereMatches = new Set<number>();
        for (const guarded of guardedPaths) {
          const indices = liveIndicesByAncestor.get(pathKey(guarded));
          if (indices === undefined) continue;
          for (const index of indices) {
            if (liveKeys[index] !== worktreeKey) elsewhereMatches.add(index);
          }
        }
        const elsewhere = elsewhereMatches.size;
        if (elsewhere > 0) return keep(`shared by ${members.length + elsewhere} threads`);
        if (members.length > 1 && worktreeOwner(members) === undefined)
          return keep(`shared by ${members.length} threads`);
        if (project === undefined) return keep("project is unavailable");
        if (!group.every((member) => storageCleanupThreadIdle(member, now, serverSettings)))
          return keep(waitForStop("thread is running or has pending work"));
        if (thread.branch === null && !scratch) {
          if (!(yield* isDetachedHead(worktreePath))) return keep("thread has no branch");
        }
        if (group.some((member) => member.branch !== thread.branch))
          return keep("a subagent thread's branch differs from this worktree's branch");
        if (yield* hasTerminal(guardedPaths)) return keep(waitForStop("open terminal"));
        if (
          [...group, ...settlementChain.slice(1)].some(
            (member) =>
              member.settledAt !== null &&
              now - Math.max(DateTime.toEpochMillis(member.updatedAt), activityAt) <
                SETTLE_SCRIPT_GRACE_MS,
          )
        )
          return keep(waitForStop("settled moments ago"));
        const old =
          !deleted &&
          settings.worktreeAfterDays !== null &&
          activityAt < now - settings.worktreeAfterDays * DAY_MS;
        const settledFor =
          settledThread?.settledAt == null
            ? null
            : now - Math.max(DateTime.toEpochMillis(settledThread.settledAt), activityAt);
        const settledDays = settledFor === null ? null : Math.floor(settledFor / DAY_MS);
        const settled =
          settledFor !== null &&
          settings.worktreeSettledAfterDays !== null &&
          settledFor >= settings.worktreeSettledAfterDays * DAY_MS;
        // A worktree is unchanged before its first commit, so only finished threads qualify.
        const unchangedApplies =
          settings.worktreeUnchanged && (settledThread !== undefined || thread.archivedAt !== null);
        let eligible = deleted || terminalTemporary || old || settled;
        let removalReason = deleted
          ? "thread was deleted"
          : terminalTemporary
            ? `temporary thread ${thread.status}`
            : old
              ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} days`
              : `settled for ${settledDays} days`;
        const notDueReason =
          !deleted && settings.worktreeAfterDays !== null
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${settings.worktreeAfterDays} days`
            : settings.worktreeSettledAfterDays !== null
              ? settledFor === null
                ? "not settled"
                : `settled for ${settledDays} of ${settings.worktreeSettledAfterDays} days`
              : settings.worktreeOnMerge
                ? "not merged"
                : unchangedApplies
                  ? "has commits beyond the default branch"
                  : settings.worktreeUnchanged
                    ? "not settled"
                    : settings.worktreeMaxCount !== null
                      ? `within maximum worktree count (${settings.worktreeMaxCount})`
                      : "no rules apply";
        // The merge and unchanged rules read Git, which a scratch folder does not have.
        if (scratch && !eligible)
          return keep(
            settings.worktreeAfterDays !== null || settings.worktreeSettledAfterDays !== null
              ? notDueReason
              : "no rules apply",
          );
        // Re-read this path's threads and sessions so new activity cancels removal; full per-worktree snapshots take seconds.
        const blockedSinceCheck = Effect.fnUntraced(function* () {
          const latestProjects = yield* projectStore.listShells();
          if (yield* containsProjectRoot(guardedPaths, [project, ...latestProjects]))
            return "contains a project checkout";
          const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
          const bindingKeys = yield* Effect.forEach(bindings, (binding) =>
            canonical(binding.worktreePath),
          );
          const bindingSpellings = yield* Effect.forEach(bindings, (binding) =>
            allPathSpellingsWithLinks(fs, path, binding.worktreePath).pipe(
              Effect.map(({ spellings, traversedLinks }) => [...spellings, ...traversedLinks]),
            ),
          );
          const latest = bindings.filter((_binding, index) => bindingKeys[index] === worktreeKey);
          const elsewhereInFolder = bindings.some((binding, index) => {
            if (bindingKeys[index] === worktreeKey || isNetworkPath(binding.worktreePath)) {
              return false;
            }
            const targets = bindingSpellings[index]!;
            return guardedPaths.some((guarded) =>
              targets.some((cwd) => pathKey(cwd) === pathKey(guarded) || inside(guarded, cwd)),
            );
          });
          if (elsewhereInFolder)
            return waitForStop("thread activity or shared worktree changed since check");
          if (yield* hasTerminal(guardedPaths)) return waitForStop("open terminal");
          if (deleted) {
            if (
              !resolveWorktreeCleanup(yield* settingsService.getSettings, thread.projectId)
                .worktreeOnDelete
            )
              return "thread or cleanup settings changed since check";
            // Durable deletion cleanup must succeed or be explicitly cancelled before removing its checkout.
            const pendingCleanup = yield* sql<{ status: string }>`
              SELECT status FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${thread.id} AND status NOT IN ('succeeded', 'cancelled')
            `.pipe(NodeSqliteClient.readOnly);
            // Failed effects never retry, so only running work can finish and free the path.
            if (pendingCleanup.some((row) => row.status !== "failed"))
              return waitForStop("thread deletion is still pending");
            if (pendingCleanup.length > 0) return "thread deletion is still pending";
          }
          const latestShells = yield* Effect.forEach(latest, (entry) =>
            projections.getThreadShell(entry.threadId),
          );
          const latestGroup = latestShells.filter((shell) => shell !== null);
          const latestKeys = yield* Effect.forEach(latestGroup, (shell) =>
            shell.worktreePath === null ? Effect.succeed(null) : canonical(shell.worktreePath),
          );
          const latestOwner = worktreeOwner(deleted ? [thread, ...latestGroup] : latestGroup);
          if (
            latestGroup.length !== group.length ||
            latestOwner?.id !== thread.id ||
            latestOwner?.branch !== thread.branch ||
            ((terminalTemporary || (!eligible && canCapEvict)) &&
              (latestOwner?.pinnedAt != null || latestOwner?.settledOverride === "active")) ||
            latestGroup.some((shell, index) => {
              const previous = group.find((member) => member.id === shell.id);
              return (
                previous === undefined ||
                shell.branch !== thread.branch ||
                !Equal.equals(shell.settledAt, previous.settledAt) ||
                (shell.settledAt !== null && !Equal.equals(shell.updatedAt, previous.updatedAt)) ||
                !storageCleanupThreadIdle(shell, now, serverSettings) ||
                latestKeys[index] !== worktreeKey ||
                storageCleanupActivityAt(shell) !== storageCleanupActivityAt(previous)
              );
            })
          )
            return waitForStop("thread activity or shared worktree changed since check");
          if (settlementChain.length > 1) {
            const ancestors = yield* Effect.forEach(settlementChain.slice(1), (ancestor) =>
              projections.getThreadShell(ancestor.id),
            );
            const latestSettlement = worktreeSettlementChain(
              latestGroup.find((shell) => shell.id === thread.id)!,
              new Map(
                [...latestGroup, ...ancestors.filter((ancestor) => ancestor !== null)].map(
                  (ancestor) => [ancestor.id, ancestor],
                ),
              ),
              now,
              serverSettings,
            ).at(-1);
            if (
              latestSettlement?.id !== settledThread?.id ||
              !Equal.equals(latestSettlement?.settledAt, settledThread?.settledAt) ||
              !Equal.equals(latestSettlement?.updatedAt, settledThread?.updatedAt)
            )
              return "parent settlement changed since check";
          }
          // Sessions can outlive their run and can be shared across app threads.
          const sessionRows = yield* sql<{ payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_provider_sessions
            WHERE status != 'stopped'
          `.pipe(NodeSqliteClient.readOnly);
          const sessions = yield* Effect.forEach(sessionRows, (row) =>
            decodeCleanupSession(row.payload_json),
          );
          // Ready persisted sessions may have released their runtime; only live sessions protect the path.
          for (const session of sessions) {
            if (
              (yield* occupies(guardedPaths, session.cwd)) &&
              (yield* providerSessions.isLive(session.id))
            )
              return waitForStop("provider session is still open");
          }
          return null;
        });
        const settingsChangedSinceCheck = Effect.gen(function* () {
          const currentSettings = yield* settingsService.getSettings;
          const current = resolveWorktreeCleanup(currentSettings, thread.projectId);
          return (
            currentSettings.autoResumeLimitedThreads !== serverSettings.autoResumeLimitedThreads ||
            currentSettings.snoozeLimitedThreads !== serverSettings.snoozeLimitedThreads ||
            Object.keys(settings).some(
              (key) =>
                current[key as keyof typeof settings] !== settings[key as keyof typeof settings],
            )
          );
        });
        if (scratch) {
          const threadIds = group.map((member) => member.id);
          const blocked =
            (yield* scratchKeepReason(worktreePath, threadIds, settings)) ??
            (yield* blockedSinceCheck());
          if (blocked !== null) return keep(blocked);
          const inspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
          if (inspection.reason !== null) return keep(inspection.reason);
          const realScratchPath = yield* fs
            .realPath(worktreePath)
            .pipe(Effect.orElseSucceed(() => worktreePath));
          return yield* withWorktreeRemoveReservation(
            fs,
            path,
            guardedPath,
            withWorkspaceLease(
              realScratchPath,
              Effect.gen(function* () {
                // Walked again under the lease: a repository deleted with the folder is gone for good.
                const finalInspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
                if (finalInspection.reason !== null) return keep(finalInspection.reason);
                // The walk takes time, so the cheap checks run last, right before removal.
                const blockedWhileMeasuring =
                  (yield* scratchKeepReason(worktreePath, threadIds, settings)) ??
                  (yield* blockedSinceCheck());
                if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
                if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
                yield* fs.remove(worktreePath, { recursive: true });
                removedWorktree = true;
                entries.push({
                  ...entry,
                  outcome: "removed",
                  reason: sentence(removalReason),
                  bytes: inspection.bytes,
                });
                // The stored path stays so the next turn recreates the folder, empty.
                yield* Effect.logInfo("storage cleanup removed scratch folder", {
                  threadId: thread.id,
                });
              }),
            ),
          );
        }
        if (taskFolder !== null) {
          // Merged and unchanged compare one branch with one default branch; a task folder has
          // a repository per folder, so only age, settling and deletion remove it.
          if (!eligible) return keep(notDueReason);
          const blockedTaskFolder = yield* blockedSinceCheck();
          if (blockedTaskFolder !== null) return keep(blockedTaskFolder);
          const realTaskPath = yield* fs
            .realPath(worktreePath)
            .pipe(Effect.orElseSucceed(() => worktreePath));
          return yield* withWorktreeRemoveReservation(
            fs,
            path,
            guardedPath,
            withWorkspaceLease(
              realTaskPath,
              Effect.gen(function* () {
                const blockedSinceLease = yield* blockedSinceCheck();
                if (blockedSinceLease !== null) return keep(blockedSinceLease);
                if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
                const checkoutBytes = new Map<string, number | null>();
                const adminDirs = new Map<string, string>();
                // Each checkout passes the checks a single worktree does, or it stays.
                const result = yield* taskFolders.remove({
                  root: taskFolder.root,
                  force: false,
                  forget: deleted,
                  projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
                  inspect: (checkout) =>
                    worktreeAdminDir(checkout.worktreePath).pipe(
                      Effect.map((adminDir) => adminDirs.set(checkout.worktreePath, adminDir)),
                      Effect.ignore,
                      Effect.andThen(
                        inspectCheckout(
                          checkout.worktreePath,
                          thread.branch,
                          settings,
                          settingsChangedSinceCheck,
                        ),
                      ),
                      Effect.tap(({ bytes }) =>
                        Effect.sync(() => checkoutBytes.set(checkout.worktreePath, bytes)),
                      ),
                      Effect.provideService(FileSystem.FileSystem, fs),
                      Effect.provideService(Path.Path, path),
                    ),
                });
                for (const removedPath of result.removed)
                  entries.push({
                    ...entry,
                    path: removedPath,
                    outcome: "removed",
                    reason: sentence(removalReason),
                    bytes: checkoutBytes.get(removedPath) ?? null,
                  });
                for (const keptCheckout of result.kept) {
                  entries.push({
                    ...entry,
                    path: keptCheckout.path,
                    reason: sentence(keptCheckout.reason),
                  });
                  const adminDir = adminDirs.get(keptCheckout.path);
                  if (adminDir !== undefined)
                    yield* noteLeftover(adminDir, { ...entry, path: keptCheckout.path });
                }
                if (result.kept.length === 0 && result.removed.length > 0) removedWorktree = true;
                if (result.kept.length > 0 && deleted && settings.worktreeOnDelete)
                  keptDeleted.push(worktreePath, worktreeKey);
                if (result.kept.length > 0 && terminalTemporary)
                  keptTerminal.push(worktreePath, worktreeKey);
                if (result.removed.length > 0)
                  yield* pruneRepositoryWorktrees(project.workspaceRoot);
                yield* gitManager.invalidateStatus(project.workspaceRoot);
                yield* Effect.logInfo("storage cleanup removed task folder", {
                  threadId: thread.id,
                  removed: result.removed.length,
                  kept: result.kept.length,
                });
              }),
            ),
          );
        }
        const removeSingleWorktree = Effect.fn("StorageCleanup.removeSingleWorktree")(function* (
          reason: string,
          knownHead: { readonly commitSha: string } | null,
          branchCleanup: {
            readonly alreadyMerged: boolean;
            readonly pullRequest: GitManager.GitBranchPullRequest | null | undefined;
          },
          replaceEntryIndex: number | null,
        ) {
          const recordKeep = (keepReason: string) => {
            if (replaceEntryIndex === null) keep(keepReason);
            return false;
          };
          let head = knownHead;
          if (head === null) {
            const pathReason = yield* worktreePathReason(worktreePath);
            if (pathReason !== null) return recordKeep(pathReason);
            if (yield* containsProjectRoot(worktreePaths, [project, ...snapshot.projects]))
              return recordKeep("contains a project checkout");
            if (yield* branchChanged(worktreePath, thread.branch)) {
              if (!deleted) yield* followBranch(worktreePath);
              return recordKeep("repository or branch changed");
            }
            head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
          }
          // A full status walks the whole checkout, so only a removable worktree pays for it.
          const changes = yield* localChangesReason(worktreePath, settings);
          if (changes !== null) return recordKeep(changes);
          const blocked = yield* blockedSinceCheck();
          if (blocked !== null) return recordKeep(blocked);
          // Inspect before the lease; provider startup must not wait for directory traversal.
          const inspection = yield* measureWorktree(worktreePath, true);
          if (inspection.reason !== null) return recordKeep(inspection.reason);
          const bytes = inspection.bytes;
          const realWorktreePath = yield* fs
            .realPath(worktreePath)
            .pipe(Effect.orElseSucceed(() => worktreePath));
          const resolvedHead = head;
          return yield* withWorktreeRemoveReservation(
            fs,
            path,
            guardedPath,
            withWorkspaceLease(
              realWorktreePath,
              Effect.gen(function* () {
                const pathReason = yield* worktreePathReason(worktreePath);
                if (pathReason !== null) return recordKeep(pathReason);
                const blockedWhileMeasuring = yield* blockedSinceCheck();
                if (blockedWhileMeasuring !== null) return recordKeep(blockedWhileMeasuring);
                if (yield* branchChanged(worktreePath, thread.branch))
                  return recordKeep("repository or branch changed since check");
                if (
                  (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
                  resolvedHead.commitSha
                )
                  return recordKeep("commit changed since check");
                const finalChanges = yield* localChangesReason(worktreePath, settings);
                if (finalChanges !== null) return recordKeep(finalChanges);
                if (yield* settingsChangedSinceCheck)
                  return recordKeep("settings changed since check");
                const submodules = yield* submoduleRemoval(worktreePath, settings);
                if (submodules.reason !== null) return recordKeep(submodules.reason);
                if (submodules.force) {
                  const submoduleChanges = yield* localChangesReason(worktreePath, settings);
                  if (submoduleChanges !== null) return recordKeep(submoduleChanges);
                }
                const repository = yield* worktreeRepository(worktreePath);
                // Forced removal already discards local files; do not widen its final-check window.
                if (settings.worktreeKeepWhen === "tracked-changes" && !submodules.force)
                  yield* cleanupGit(worktreePath, ["clean", "-ffdx"], "git clean");
                const adminDir = yield* worktreeAdminDir(worktreePath);
                yield* removeLinkedWorktree({
                  operation: "StorageCleanup.cleanupGit",
                  cwd: repository,
                  worktreePath,
                  // Git requires force for submodules; recursive checks above cannot make removal atomic.
                  force: submodules.force,
                  execute: git.execute,
                  run: (args) => cleanupGit(repository, [...args], "git worktree remove"),
                }).pipe(Effect.tapError(() => noteLeftover(adminDir, entry)));
                const removedEntry: StorageCleanupReportEntry = {
                  ...entry,
                  outcome: "removed",
                  reason: sentence(reason),
                  bytes,
                };
                if (replaceEntryIndex === null) entries.push(removedEntry);
                else entries[replaceEntryIndex] = removedEntry;
                removedWorktree = true;
                yield* deleteTemporaryBranchIfSafe({
                  repository,
                  branch: thread.branch,
                  alreadyMerged: branchCleanup.alreadyMerged,
                  pullRequest: branchCleanup.pullRequest,
                  excludedThreadIds: new Set(members.map((member) => member.id)),
                });
                yield* pruneRepositoryWorktrees(repository);
                yield* gitManager.invalidateStatus(project.workspaceRoot);
                // Preserve branch/path so ProviderTurnStartService can recreate the checkout on resume.
                yield* Effect.logInfo("storage cleanup removed worktree", { threadId: thread.id });
                return true;
              }),
            ),
          );
        });
        const registerCapCandidate = (
          entryIndex: number,
          knownHead: { readonly commitSha: string } | null,
          branchCleanup: {
            readonly alreadyMerged: boolean;
            readonly pullRequest: GitManager.GitBranchPullRequest | null | undefined;
          },
        ) => {
          if (!canCapEvict) return;
          capCandidates.push({
            projectId: thread.projectId,
            entryIndex,
            activityAt,
            prioritized: settledThread !== undefined || thread.archivedAt !== null,
            evict: (maxCount) =>
              removeSingleWorktree(
                `exceeded maximum worktree count (${maxCount})`,
                knownHead,
                branchCleanup,
                entryIndex,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.orElseSucceed(() => false),
              ),
          });
        };
        // Only Git-based rules can make a not-yet-due worktree eligible, so skip Git otherwise.
        if (!eligible && !unchangedApplies && !settings.worktreeOnMerge) {
          registerCapCandidate(keep(notDueReason), null, {
            alreadyMerged: false,
            pullRequest: undefined,
          });
          return;
        }
        const pathReason = yield* worktreePathReason(worktreePath);
        if (pathReason !== null) return keep(pathReason);
        if (yield* containsProjectRoot(worktreePaths, [project, ...snapshot.projects]))
          return keep("contains a project checkout");
        if (yield* branchChanged(worktreePath, thread.branch)) {
          // A deleted owner cannot follow, so its remaining subagents stay on its branch.
          if (!deleted) yield* followBranch(worktreePath);
          return keep("repository or branch changed");
        }
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        let alreadyMerged = false;
        let checkedPullRequest: GitManager.GitBranchPullRequest | null | undefined = undefined;
        if (!eligible) {
          const repositoryCwd = path.resolve(project.workspaceRoot);
          const remotes = yield* git.execute({
            operation: "StorageCleanup.listRemotes",
            cwd: repositoryCwd,
            args: ["remote"],
          });
          const remote =
            remotes.stdout.trim() === ""
              ? null
              : yield* git.resolvePrimaryRemoteName(repositoryCwd);
          let branch: string | null | undefined;
          let defaultRef: string;
          if (remote === null) {
            if (!unchangedApplies) {
              registerCapCandidate(
                keep(
                  settings.worktreeUnchanged
                    ? notDueReason
                    : "no remote is configured for merged-worktree cleanup",
                ),
                head,
                { alreadyMerged: false, pullRequest: undefined },
              );
              return;
            }
            const projectHead = yield* git.execute({
              operation: "StorageCleanup.resolveProjectBranch",
              cwd: repositoryCwd,
              args: ["symbolic-ref", "--quiet", "HEAD"],
              allowNonZeroExit: true,
            });
            if (projectHead.exitCode !== 0) {
              registerCapCandidate(keep("project branch is unavailable"), head, {
                alreadyMerged: false,
                pullRequest: undefined,
              });
              return;
            }
            defaultRef = projectHead.stdout.trim();
            branch = defaultRef.slice("refs/heads/".length);
          } else {
            const defaultBranchKey = `${repositoryCwd}\0${remote}`;
            branch = defaultBranches.get(defaultBranchKey);
            if (branch === undefined) {
              branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
              // Without a local HEAD ref, only the remote can identify its default;
              // a conventional name may be a feature branch.
              if (branch === null) {
                branch = yield* git
                  .execute({
                    operation: "StorageCleanup.resolveDefaultBranch",
                    cwd: repositoryCwd,
                    args: ["ls-remote", "--symref", "--", remote, "HEAD"],
                    timeoutMs: 20_000,
                  })
                  .pipe(
                    Effect.map(
                      (result) =>
                        /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
                    ),
                    Effect.orElseSucceed(() => null),
                  );
              }
              defaultBranches.set(defaultBranchKey, branch);
            }
            if (branch === null) {
              registerCapCandidate(keep("default branch is unavailable"), head, {
                alreadyMerged: false,
                pullRequest: undefined,
              });
              return;
            }
            defaultRef = `refs/remotes/${remote}/${branch}`;
            const refreshed =
              refreshedDefaultRefs.get(repositoryCwd) ??
              new Map<string, Exit.Exit<void, GitCommandError>>();
            let refresh = refreshed.get(defaultRef);
            if (refresh === undefined) {
              refresh = yield* Effect.exit(
                git.fetchRemoteTrackingBranch({
                  cwd: repositoryCwd,
                  remoteName: remote,
                  remoteBranch: branch,
                }),
              );
              refreshed.set(defaultRef, refresh);
              refreshedDefaultRefs.set(repositoryCwd, refreshed);
            }
            yield* refresh;
          }
          const base = yield* git.resolveCommit({
            cwd: worktreePath,
            revision: defaultRef,
          });
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.integratedBranch",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          const integrated = ancestor.exitCode === 0;
          if (integrated) alreadyMerged = true;
          eligible = integrated && unchangedApplies;
          if (eligible)
            removalReason =
              remote === null
                ? "no commits beyond the project branch"
                : "no commits beyond the default branch";
          // A subagent's isolated branch ships through its parent's pull request or a direct
          // merge, never a pull request of its own, so a finished one counts once on the default.
          const subagentFinished =
            settings.worktreeOnMerge &&
            thread.lineage.relationshipToParent === "subagent" &&
            settledThread !== undefined;
          if (!eligible && integrated && remote !== null && subagentFinished) {
            eligible = true;
            removalReason = "work is on the default branch";
          }
          if (!eligible && remote !== null && settings.worktreeOnMerge && thread.branch !== null) {
            const pullRequest = yield* gitManager.branchPullRequest(
              { cwd: worktreePath, branch: thread.branch },
              { refresh: true, includeHeadRepository: true },
            );
            checkedPullRequest = pullRequest;
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: thread.branch,
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated,
            });
            if (eligible) {
              alreadyMerged = true;
              removalReason = "pull request was merged";
            }
          }
          // Squash and rebase merges leave a subagent's commits off the default branch, so
          // its work counts as shipped when a parent's merged pull request head contains it.
          if (!eligible && subagentFinished && remote !== null) {
            const seen = new Set<string>([thread.id]);
            let child: Pick<OrchestrationV2ThreadShell, "lineage"> = thread;
            while (!eligible && child.lineage.relationshipToParent === "subagent") {
              const parent = threadsById.get(child.lineage.parentThreadId!);
              if (parent === undefined || seen.has(parent.id)) break;
              seen.add(parent.id);
              child = parent;
              if (parent.branch === null || parent.branch === thread.branch) continue;
              const pullRequest = yield* gitManager.branchPullRequest(
                { cwd: worktreePath, branch: parent.branch },
                { refresh: true, includeHeadRepository: true },
              );
              const headSha = pullRequest?.headSha;
              if (
                pullRequest?.state !== "merged" ||
                pullRequest.baseRef !== branch ||
                typeof headSha !== "string" ||
                !/^[0-9a-f]{40,64}$/i.test(headSha)
              )
                continue;
              const shipped = yield* git.execute({
                operation: "StorageCleanup.shippedThroughParent",
                cwd: worktreePath,
                args: ["merge-base", "--is-ancestor", head.commitSha, headSha],
                allowNonZeroExit: true,
              });
              eligible = shipped.exitCode === 0;
              if (eligible) {
                alreadyMerged = true;
                removalReason = "parent's pull request was merged";
              }
            }
          }
          if (!eligible && remote === null) {
            registerCapCandidate(
              keep(integrated ? notDueReason : "has commits beyond the project branch"),
              head,
              { alreadyMerged, pullRequest: checkedPullRequest },
            );
            return;
          }
        }
        if (!eligible) {
          registerCapCandidate(keep(notDueReason), head, {
            alreadyMerged,
            pullRequest: checkedPullRequest,
          });
          return;
        }
        yield* removeSingleWorktree(
          removalReason,
          head,
          { alreadyMerged, pullRequest: checkedPullRequest },
          null,
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              ...entry,
              outcome: "failed",
              reason: cleanupFailureReason(error),
            });
            if (deleted && settings.worktreeOnDelete) keptDeleted.push(worktreePath, worktreeKey);
            if (terminalTemporary) keptTerminal.push(worktreePath, worktreeKey);
            yield* Effect.logWarning("storage cleanup failed for worktree", {
              threadId: thread.id,
              error,
            });
          }),
        ),
      );
      if (worktreeExists && !deleted && !removedWorktree) {
        survivingByProject.set(
          thread.projectId,
          (survivingByProject.get(thread.projectId) ?? 0) + 1,
        );
      }
    }
    // Enforce per-project worktree count caps by evicting the oldest clean idle checkouts.
    for (const [projectId, surviving] of survivingByProject) {
      const maxCount = resolveWorktreeCleanup(serverSettings, projectId).worktreeMaxCount;
      if (maxCount === null || surviving <= maxCount) continue;
      let remaining = surviving;
      const ordered = capCandidates
        .filter((candidate) => candidate.projectId === projectId)
        .toSorted((left, right) => {
          if (left.prioritized !== right.prioritized) return left.prioritized ? -1 : 1;
          return left.activityAt - right.activityAt;
        });
      for (const candidate of ordered) {
        if (remaining <= maxCount) break;
        if (yield* candidate.evict(maxCount)) remaining--;
      }
    }
    // Periodically prune stale git worktree metadata on repositories with registered worktrees.
    if (trigger === "automatic") {
      for (const project of snapshot.projects) {
        if (isNetworkPath(project.workspaceRoot)) continue;
        const worktreesAdmin = path.join(project.workspaceRoot, ".git", "worktrees");
        if (yield* fs.exists(worktreesAdmin).pipe(Effect.orElseSucceed(() => false))) {
          yield* pruneRepositoryWorktrees(project.workspaceRoot);
        }
      }
    }
    yield* reportOrphanWorktrees(
      roots,
      yield* projectStore.list({ includeDeleted: true }),
      entries,
      scratchRoot,
      trigger,
    );
    return { deletedWaiting, keptDeleted, terminalWaiting, keptTerminal };
  });

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    // A symlinked parent (a linked zxcz Code home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError | ServerSettingsError> {
      for (const name of yield* fs.readDirectory(directory)) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") continue;
        if ((yield* fs.realPath(target)) !== target) continue;
        if (stat.type === "Directory" && rotatedLogs) {
          yield* visit(target);
        } else if (stat.type === "File" && (!rotatedLogs || /\.(?:log|ndjson)\.\d+$/.test(name))) {
          const modified = Option.getOrNull(stat.mtime);
          if (modified !== null && modified.getTime() < now - days * DAY_MS) {
            const current = (yield* settingsService.getSettings).storageCleanup;
            if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
              return;
            yield* fs.remove(target);
            removed.files++;
            removed.bytes += Number(stat.size);
          }
        }
      }
    });
    yield* visit(realRoot);
    return removed;
  });

  type Owner = { threadId: ThreadId; parentThreadId: ThreadId | null };
  // Re-import takes the same thread lock. Follow-up commands lock parents before children.
  const withOwnerLocks = <A, E, R>(owners: Owner[], effect: Effect.Effect<A, E, R>) => {
    const pending = new Map(owners.map((owner) => [owner.threadId, owner]));
    const ordered: ThreadId[] = [];
    for (const id of [...pending.keys()].sort()) {
      const chain: ThreadId[] = [];
      let owner = pending.get(id);
      while (owner) {
        pending.delete(owner.threadId);
        chain.push(owner.threadId);
        owner = owner.parentThreadId === null ? undefined : pending.get(owner.parentThreadId);
      }
      ordered.push(...chain.reverse());
    }
    return ordered.reduceRight((locked, id) => threadCommands.withLock(id, locked), effect);
  };

  const reportRef = yield* SubscriptionRef.make<StorageCleanupReport | null>(null);
  const cleanCheckpointRefs = Effect.fn("StorageCleanup.cleanCheckpointRefs")(function* () {
    // Forks display their source history even after its thread is deleted. Keep
    // that ancestry, including deleted intermediate forks and archived children.
    const candidates = sql<{
      threadId: ThreadId;
      parentThreadId: ThreadId | null;
      deletedAt: string;
      worktreePath: string | null;
      workspaceRoot: string | null;
      scopeId: string | null;
      cwd: string | null;
    }>`
      WITH RECURSIVE retained_checkpoint_threads(thread_id) AS (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
        UNION
        SELECT COALESCE(
          CASE WHEN json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
            THEN json_extract(t.payload_json, '$.forkedFrom.threadId') END,
          -- A damaged or stripped fork row no longer names its source, but the transfer that made the fork does.
          (
            SELECT transfer.source_thread_id
            FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.type = 'fork' AND transfer.target_thread_id = t.thread_id
            LIMIT 1
          )
        )
        FROM orchestration_v2_projection_threads t
        JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
      )
      SELECT t.thread_id AS "threadId", t.deleted_at AS "deletedAt",
        json_extract(t.payload_json, '$.lineage.parentThreadId') AS "parentThreadId",
        json_extract(t.payload_json, '$.worktreePath') AS "worktreePath",
        p.workspace_root AS "workspaceRoot", s.scope_id AS "scopeId",
        json_extract(s.payload_json, '$.cwd') AS cwd
      FROM orchestration_v2_projection_threads t
        INDEXED BY orchestration_v2_projection_threads_deleted_idx
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      LEFT JOIN orchestration_v2_projection_checkpoint_scopes s
        ON s.thread_id = t.thread_id AND json_valid(s.payload_json)
      WHERE t.deleted_at IS NOT NULL
        -- One unreadable row must not fail the sweep for every other deleted thread.
        AND json_valid(t.payload_json)
        AND NOT EXISTS (SELECT 1 FROM retained_checkpoint_threads WHERE thread_id = t.thread_id)
        -- If any retained thread or ancestor has unreadable JSON and no fork transfer record,
        -- its ancestry is unknown; skip deleting refs this sweep rather than pruning a live fork's ancestor.
        AND NOT EXISTS (
          SELECT 1
          FROM retained_checkpoint_threads retained
          JOIN orchestration_v2_projection_threads rt ON rt.thread_id = retained.thread_id
          WHERE NOT json_valid(rt.payload_json)
            AND NOT EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_context_transfers AS transfer
              WHERE transfer.type = 'fork' AND transfer.target_thread_id = rt.thread_id
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox e
          WHERE e.thread_id = t.thread_id AND e.status IN ('pending', 'running')
        )
    `.pipe(NodeSqliteClient.readOnly);
    const rows = yield* candidates;
    const deletedAt = new Map(rows.map((row) => [row.threadId, row.deletedAt]));
    const stillEligible = candidates.pipe(
      Effect.map((current) => {
        const ids = new Set<ThreadId>();
        for (const row of current) {
          if (deletedAt.get(row.threadId) === row.deletedAt) ids.add(row.threadId);
        }
        return ids;
      }),
    );
    const targets = new Map<string, Set<string>>();
    const ownerByPrefix = new Map<string, Owner>();
    for (const row of rows) {
      // Derive ownership from tombstones, never from absence in this database:
      // another zxcz Code home can own refs in the same Git repository.
      const prefixes = [`refs/t3/checkpoints/${Base64Url.encode(row.threadId)}/turn/`];
      if (row.scopeId !== null) {
        prefixes.push(
          (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make(row.scopeId),
            ordinalWithinScope: 0,
          })).slice(0, -1),
        );
      }
      for (const prefix of prefixes) ownerByPrefix.set(prefix, row);
      // A worktree may already be gone; its refs live in the shared repository.
      for (const cwd of [row.cwd, row.worktreePath, row.workspaceRoot]) {
        if (cwd === null || isNetworkPath(cwd)) continue;
        const key = path.resolve(cwd);
        const owned = targets.get(key) ?? new Set<string>();
        for (const prefix of prefixes) owned.add(prefix);
        targets.set(key, owned);
      }
    }
    const repositories = new Map<string, { cwd: string; prefixes: Set<string> }>();
    for (const [cwd, prefixes] of targets) {
      yield* Effect.gen(function* () {
        if (isNetworkPath(cwd)) return;
        const expandedCwd = yield* expandSymlinkHops(fs, path, cwd);
        if (
          expandedCwd.hitNetworkPath ||
          expandedCwd.hitLoopOrLimit ||
          isNetworkPath(expandedCwd.resolved)
        ) {
          return;
        }
        const cwdMeta = yield* findNearestLocalGitMetadata(expandedCwd.resolved).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        if (cwdMeta.kind === "unsafe_network") return;
        if (!(yield* fs.exists(expandedCwd.resolved))) return;
        const result = yield* git.execute({
          operation: "StorageCleanup.checkpointRepository",
          cwd: expandedCwd.resolved,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
        });
        if (result.exitCode !== 0) return;
        const rawCommonDir = result.stdout.replace(/\r?\n$/, "");
        if (rawCommonDir.length === 0 || isNetworkPath(rawCommonDir)) return;
        const commonDirOption = yield* resolveSafeLocalPath(fs, path, rawCommonDir);
        if (Option.isNone(commonDirOption)) return;
        const commonDir = commonDirOption.value;
        const repository = repositories.get(commonDir) ?? {
          cwd: expandedCwd.resolved,
          prefixes: new Set<string>(),
        };
        for (const prefix of prefixes) repository.prefixes.add(prefix);
        repositories.set(commonDir, repository);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    for (const [commonDir, { cwd, prefixes }] of repositories) {
      // Small sets of deleted scopes need not enumerate active threads' refs.
      // For large sets, retain the single broad query rather than spawning
      // multiple Git processes or building an unbounded command line.
      const patterns =
        prefixes.size <= 64
          ? [...prefixes].map((prefix) => prefix.slice(0, -1))
          : ["refs/t3/checkpoints/", "refs/t3/orchestration-v2/checkpoints/"];
      const result = yield* git
        .execute({
          operation: "StorageCleanup.listCheckpointRefs",
          cwd,
          args: ["for-each-ref", "--format=%(refname)", ...patterns],
          maxOutputBytes: 16 * 1024 * 1024,
        })
        .pipe(
          Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
        );
      if (!result) continue;
      const owners = [...prefixes].map((prefix) => ownerByPrefix.get(prefix)!);
      yield* Effect.gen(function* () {
        const current = yield* stillEligible;
        for (const prefix of prefixes) {
          if (!current.has(ownerByPrefix.get(prefix)!.threadId)) prefixes.delete(prefix);
        }
        yield* CheckpointCaptureIndex.removeForScopes(fs, path, commonDir, prefixes);
        const refs = result.stdout.split("\n").filter((ref) => {
          const ordinalStart = ref.lastIndexOf("/") + 1;
          return (
            prefixes.has(ref.slice(0, ordinalStart)) &&
            /^(0|[1-9]\d*)$/.test(ref.slice(ordinalStart))
          );
        });
        if (refs.length === 0) return;
        yield* git.execute({
          operation: "StorageCleanup.deleteCheckpointRefs",
          cwd,
          // Remove a symbolic checkpoint itself, never its branch/tag target.
          args: ["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", "-z", "--stdin"],
          stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
        });
        yield* Effect.logInfo("storage cleanup removed checkpoint refs", { refCount: refs.length });
      }).pipe(
        (effect) => withOwnerLocks(owners, effect),
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
    }
  });
  const cleanAntigravityStorage = Effect.fn("StorageCleanup.cleanAntigravityStorage")(function* (
    now: number,
  ) {
    const antigravityRoot = path.join(config.stateDir, "providers", "antigravity");
    if (!(yield* fs.exists(antigravityRoot))) return;
    const realRoot = yield* fs.realPath(antigravityRoot);
    const realParent = yield* fs.realPath(path.dirname(antigravityRoot));
    if (realRoot !== path.join(realParent, path.basename(antigravityRoot))) return;

    const providerThreadRows = yield* sql<{
      nativeId: string;
      providerSessionId: string | null;
      providerStatus: string;
      deletedAt: string | null;
      hasActiveRun: number;
      hasPendingOutbox: number;
    }>`
      SELECT
        json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS "nativeId",
        pt.provider_session_id AS "providerSessionId",
        pt.status AS "providerStatus",
        t.deleted_at AS "deletedAt",
        CASE WHEN t.deleted_at IS NULL AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = pt.thread_id AND r.status IN ('queued', 'starting', 'running')
        ) THEN 1 ELSE 0 END AS "hasActiveRun",
        CASE WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox e
          WHERE e.thread_id = pt.thread_id AND e.status IN ('pending', 'running')
        ) THEN 1 ELSE 0 END AS "hasPendingOutbox"
      FROM orchestration_v2_projection_provider_threads pt
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
      WHERE pt.driver = 'antigravity'
        AND json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);

    const liveSessionIds = new Set<string>();
    for (const row of providerThreadRows) {
      if (
        row.providerSessionId !== null &&
        !liveSessionIds.has(row.providerSessionId) &&
        (yield* providerSessions.isLive(ProviderSessionId.make(row.providerSessionId)))
      ) {
        liveSessionIds.add(row.providerSessionId);
      }
    }

    const activeNativeIds = new Set<string>();
    const retainedNativeIds = new Set<string>();
    const deletedCandidateNativeIds = new Set<string>();
    for (const row of providerThreadRows) {
      const nativeId = row.nativeId.trim();
      if (!isSafeSingleSegment(nativeId)) continue;
      const isLiveSession =
        row.providerSessionId !== null && liveSessionIds.has(row.providerSessionId);
      if (
        isLiveSession ||
        row.providerStatus === "active" ||
        row.hasActiveRun === 1 ||
        row.hasPendingOutbox === 1
      ) {
        activeNativeIds.add(nativeId);
        retainedNativeIds.add(nativeId);
        continue;
      }
      if (row.deletedAt === null) {
        retainedNativeIds.add(nativeId);
      } else {
        deletedCandidateNativeIds.add(nativeId);
      }
    }
    const deletedNativeIds = new Set<string>();
    for (const nativeId of deletedCandidateNativeIds) {
      if (!retainedNativeIds.has(nativeId)) {
        deletedNativeIds.add(nativeId);
      }
    }

    const realNonSymlinkDir = Effect.fnUntraced(function* (directory: string) {
      if (!inside(realRoot, directory)) return null;
      const stat = yield* fs.lstat(directory).pipe(Effect.orElseSucceed(() => null));
      if (stat === null || stat.type !== "Directory") return null;
      const resolved = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => null));
      if (resolved === null || resolved !== directory || !inside(realRoot, resolved)) return null;
      return resolved;
    });

    const scratchCutoffMs = now - ANTIGRAVITY_SCRATCH_IDLE_MS;
    const inspectIdleTree = Effect.fnUntraced(function* (rootDir: string) {
      const rootStat = yield* fs.lstat(rootDir).pipe(Effect.orElseSucceed(() => null));
      if (rootStat === null || rootStat.type !== "Directory") return null;
      const rootMtime = Option.getOrNull(rootStat.mtime);
      if (rootMtime === null || rootMtime.getTime() >= scratchCutoffMs) return null;

      let bytes = 0;
      let files = 0;
      const stack = [rootDir];
      while (stack.length > 0) {
        const current = stack.pop()!;
        const entries = yield* fs.readDirectory(current).pipe(Effect.orElseSucceed(() => null));
        if (entries === null) return null;
        for (const name of entries) {
          const child = path.join(current, name);
          if (!inside(rootDir, child)) return null;
          const stat = yield* fs.lstat(child).pipe(Effect.orElseSucceed(() => null));
          if (stat === null) return null;
          const mtime = Option.getOrNull(stat.mtime);
          if (mtime === null || mtime.getTime() >= scratchCutoffMs) return null;
          if (stat.type === "Directory") {
            stack.push(child);
          } else {
            files++;
            if (stat.type === "File") {
              bytes += Number(stat.size);
            }
          }
        }
      }
      return { bytes, files };
    });

    let removedScratchDirs = 0;
    let removedDeletedSessions = 0;
    let bytesFreed = 0;

    const profiles = yield* fs.readDirectory(realRoot).pipe(Effect.orElseSucceed(() => []));
    for (const profileName of profiles) {
      if (!isSafeSingleSegment(profileName)) continue;
      const profileDir = yield* realNonSymlinkDir(path.join(realRoot, profileName));
      if (profileDir === null) continue;
      const acpDir = yield* realNonSymlinkDir(path.join(profileDir, "antigravity-acp"));
      if (acpDir === null) continue;

      const conversationsDir = yield* realNonSymlinkDir(path.join(acpDir, "conversations"));
      const annotationsDir = yield* realNonSymlinkDir(path.join(acpDir, "annotations"));
      const brainDir = yield* realNonSymlinkDir(path.join(acpDir, "brain"));

      // 1. Reclaim Antigravity conversation DBs, annotations, and brain dirs for deleted threads.
      for (const nativeId of deletedNativeIds) {
        let removedAny = false;
        if (brainDir !== null) {
          const convBrainDir = yield* realNonSymlinkDir(path.join(brainDir, nativeId));
          if (convBrainDir !== null) {
            yield* fs.remove(convBrainDir, { recursive: true, force: true }).pipe(Effect.ignore);
            removedAny = true;
          }
        }
        if (conversationsDir !== null) {
          for (const suffix of ANTIGRAVITY_CONVERSATION_SUFFIXES) {
            const target = path.join(conversationsDir, `${nativeId}${suffix}`);
            const stat = yield* fs.lstat(target).pipe(Effect.orElseSucceed(() => null));
            if (stat === null || stat.type === "SymbolicLink") continue;
            bytesFreed += Number(stat.size);
            yield* fs.remove(target, { force: true }).pipe(Effect.ignore);
            removedAny = true;
          }
        }
        if (annotationsDir !== null) {
          const target = path.join(annotationsDir, `${nativeId}.pbtxt`);
          const stat = yield* fs.lstat(target).pipe(Effect.orElseSucceed(() => null));
          if (stat !== null && stat.type !== "SymbolicLink") {
            bytesFreed += Number(stat.size);
            yield* fs.remove(target, { force: true }).pipe(Effect.ignore);
            removedAny = true;
          }
        }
        if (removedAny) {
          removedDeletedSessions++;
        }
      }

      // 2. Reclaim idle brain/<conversationId>/scratch directories (e.g. build/target caches)
      // while keeping conversation DBs and brain artifacts intact.
      if (brainDir === null) continue;
      const conversations = yield* fs.readDirectory(brainDir).pipe(Effect.orElseSucceed(() => []));
      for (const convId of conversations) {
        if (!isSafeSingleSegment(convId) || activeNativeIds.has(convId)) continue;
        const convDir = yield* realNonSymlinkDir(path.join(brainDir, convId));
        if (convDir === null) continue;
        const scratchDir = yield* realNonSymlinkDir(path.join(convDir, "scratch"));
        if (scratchDir === null) continue;
        const idle = yield* inspectIdleTree(scratchDir);
        if (idle === null) continue;
        yield* fs.remove(scratchDir, { recursive: true, force: true }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              removedScratchDirs++;
              bytesFreed += idle.bytes;
            }),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("Antigravity scratch directory cleanup failed", {
              path: scratchDir,
              cause,
            }),
          ),
        );
      }
    }

    if (removedScratchDirs > 0 || removedDeletedSessions > 0) {
      yield* Effect.logInfo("storage cleanup removed Antigravity scratch/session files", {
        removedScratchDirs,
        removedDeletedSessions,
        bytesFreed,
      });
    }
  });
  // Deleted and terminal temporary worktrees wait on session stops: any stop while one waits,
  // or a stop inside one kept for another reason. Pending triggers stay active until swept.
  let deletedWorktreeWaits = true;
  let keptDeletedWorktrees: ReadonlyArray<string> = [];
  let deletions = 0;
  let sweptDeletions = 0;
  let terminalWorktreeWaits = false;
  let keptTerminalWorktrees: ReadonlyArray<string> = [];
  let terminalReclaims = 0;
  let sweptTerminalReclaims = 0;
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    trigger: StorageCleanupReport["trigger"],
  ) {
    const deletionsAtStart = deletions;
    const terminalReclaimsAtStart = terminalReclaims;
    const now = yield* Clock.currentTimeMillis;
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const entries: StorageCleanupReportEntry[] = [];
    yield* cleanCheckpointRefs().pipe(
      Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
    );
    yield* cleanAntigravityStorage(now).pipe(
      Effect.catch((cause) => Effect.logWarning("Antigravity storage cleanup failed", { cause })),
    );
    yield* retryLeftovers(entries).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: `Could not read the record of leftover git metadata: ${cleanupFailureReason(error)}`,
            path: leftoversPath,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("storage cleanup could not read leftover git metadata", {
            error,
          });
        }),
      ),
    );
    const worktreesResult = yield* cleanWorktrees(serverSettings, now, entries, trigger).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          yield* Effect.logWarning("worktree cleanup failed", { error });
          return {
            deletedWaiting: true,
            keptDeleted: [] as ReadonlyArray<string>,
            terminalWaiting: true,
            keptTerminal: [] as ReadonlyArray<string>,
          };
        }),
      ),
    );
    deletedWorktreeWaits = worktreesResult.deletedWaiting;
    keptDeletedWorktrees = worktreesResult.keptDeleted;
    sweptDeletions = deletionsAtStart;
    terminalWorktreeWaits = worktreesResult.terminalWaiting;
    keptTerminalWorktrees = worktreesResult.keptTerminal;
    sweptTerminalReclaims = terminalReclaimsAtStart;
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: config.browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
      },
      {
        kind: "logs" as const,
        root: config.logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
      },
    ]) {
      if (category.days === null) continue;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason: files === 0 ? "No expired files" : `Removed ${files} ${category.label}`,
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: files > 0 ? bytes : null,
            files: files > 0 ? files : null,
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              kind: category.kind,
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: removed.files > 0 ? removed.bytes : null,
              files: removed.files > 0 ? removed.files : null,
            });
            yield* Effect.logWarning("storage file cleanup failed", { kind: category.kind, error });
          }),
        ),
      );
    }
    const counts = { removed: 0, kept: 0, failed: 0 };
    let bytesFreed = 0;
    for (const entry of entries) {
      counts[entry.outcome]++;
      if (entry.outcome !== "kept") bytesFreed += entry.bytes ?? 0;
    }
    const priority = (entry: StorageCleanupReportEntry) =>
      entry.outcome === "failed"
        ? 0
        : entry.outcome === "removed"
          ? 1
          : entry.kind === "worktree" && entry.threadId === null
            ? 2
            : 3;
    const latestReport: StorageCleanupReport = {
      trigger,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: entries.sort((a, b) => priority(a) - priority(b)).slice(0, REPORT_ENTRY_LIMIT),
      counts,
      bytesFreed,
      omittedCount: Math.max(0, entries.length - REPORT_ENTRY_LIMIT),
    };
    yield* SubscriptionRef.set(reportRef, latestReport);
    return latestReport;
  });
  const automaticSweepQueued = yield* Ref.make(false);
  const worker = yield* makeDrainableWorker(
    (completion: Deferred.Deferred<StorageCleanupReport, ServerSettingsError> | undefined) =>
      (completion === undefined ? Ref.set(automaticSweepQueued, false) : Effect.void).pipe(
        Effect.andThen(
          withUpdateAdmission(sweep(completion === undefined ? "automatic" : "manual")),
        ),
        Effect.exit,
        Effect.flatMap((exit) =>
          completion === undefined
            ? exit.pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("storage cleanup failed", { cause }),
                ),
              )
            : Deferred.done(completion, exit).pipe(Effect.asVoid),
        ),
      ),
  );
  const requestSweep = Ref.getAndSet(automaticSweepQueued, true).pipe(
    Effect.flatMap((queued) => (queued ? Effect.void : worker.enqueue(undefined))),
  );
  const runNow = Effect.gen(function* () {
    const completion = yield* Deferred.make<StorageCleanupReport, ServerSettingsError>();
    yield* worker.enqueue(completion);
    return yield* Deferred.await(completion);
  });

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const unsubscribe = yield* terminals.subscribeMetadata((event) =>
      Effect.sync(() => {
        if (event.type === "snapshot") {
          liveTerminals.clear();
          for (const terminal of event.terminals) noteTerminal(terminal);
        } else if (event.type === "upsert") {
          noteTerminal(event.terminal);
        } else {
          const threadTerminals = liveTerminals.get(event.threadId);
          threadTerminals?.delete(event.terminalId);
          if (threadTerminals?.size === 0) liveTerminals.delete(event.threadId);
        }
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    const changes = yield* settingsService.subscribeChanges;
    const events = engine.streamDomainEvents;
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    yield* forkParked(
      requestSweep.pipe(
        Effect.andThen(worker.drain),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) => {
        if (
          Equal.equals(settings.storageCleanup, lastSettings.storageCleanup) &&
          Equal.equals(settings.worktreeCleanup, lastSettings.worktreeCleanup) &&
          sameProjectWorktreePolicies(settings, lastSettings)
        )
          return Effect.void;
        lastSettings = settings;
        return requestSweep;
      }),
    );
    const matchesKeptWorktree = (
      keptList: ReadonlyArray<string>,
      cwdCandidates: ReadonlyArray<string>,
    ) =>
      keptList.some((worktreePath) =>
        cwdCandidates.some((cwd) => pathKey(worktreePath) === cwd || inside(worktreePath, cwd)),
      );
    yield* forkParked(
      Stream.runForEach(events, (event) =>
        Effect.gen(function* () {
          if (event.type === "thread.deleted") {
            deletions++;
            return yield* requestSweep;
          }
          if (
            event.type === "run.updated" &&
            TERMINAL_RECLAIM_STATUSES.has(event.payload.status) &&
            anyWorktreePolicy(lastSettings, worktreeCleanupEnabled)
          ) {
            const shell = yield* projections
              .getThreadShell(event.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (
              shell !== null &&
              shell.worktreePath !== null &&
              storageCleanupTemporaryThread(shell)
            ) {
              terminalReclaims++;
              return yield* requestSweep;
            }
            return;
          }
          if (
            event.type !== "provider-session.updated" ||
            (event.payload.status !== "stopped" && event.payload.status !== "error")
          )
            return;
          const deletePolicyEnabled = anyWorktreePolicy(
            lastSettings,
            (rules) => rules.worktreeOnDelete,
          );
          const cleanupPolicyEnabled = anyWorktreePolicy(lastSettings, worktreeCleanupEnabled);
          if (!deletePolicyEnabled && !cleanupPolicyEnabled) return;
          const rawCwd = pathKey(event.payload.cwd);
          const canonicalCwd = isNetworkPath(event.payload.cwd)
            ? rawCwd
            : pathKey(
                yield* canonicalizeExistingAncestor(fs, path, path.resolve(event.payload.cwd)),
              );
          const cwdCandidates = rawCwd === canonicalCwd ? [rawCwd] : [rawCwd, canonicalCwd];
          const deletedNeedsSweep =
            deletePolicyEnabled &&
            (deletedWorktreeWaits ||
              deletions !== sweptDeletions ||
              matchesKeptWorktree(keptDeletedWorktrees, cwdCandidates));
          const terminalNeedsSweep =
            cleanupPolicyEnabled &&
            (terminalWorktreeWaits ||
              terminalReclaims !== sweptTerminalReclaims ||
              matchesKeptWorktree(keptTerminalWorktrees, cwdCandidates));
          if (!deletedNeedsSweep && !terminalNeedsSweep) return;
          if (event.payload.status === "error") {
            if (yield* providerSessions.isLive(event.payload.id)) return;
          }
          return yield* requestSweep;
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Storage cleanup event stream failed", { cause }),
        ),
      ),
    );
    if (Option.isSome(milestoneHub)) {
      const workflowEnded = yield* milestoneHub.value.subscribe({
        types: ["workflow.run_ended"],
        includeSubagentChildren: true,
      });
      yield* forkParked(
        Stream.runForEach(workflowEnded, () =>
          Effect.sync(() => anyWorktreePolicy(lastSettings, worktreeCleanupEnabled)).pipe(
            Effect.flatMap((enabled) => {
              if (!enabled) return Effect.void;
              terminalReclaims++;
              return requestSweep;
            }),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Storage cleanup milestone stream failed", { cause }),
          ),
        ),
      );
    }
  });
  yield* start();
  return StorageCleanup.of({
    runNow,
    latestReport: SubscriptionRef.get(reportRef),
    reports: SubscriptionRef.changes(reportRef),
    drain: worker.drain,
  });
});

export const layer = Layer.effect(StorageCleanup, make);
