import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import {
  createTurnTaintGuard,
  HIGH_RISK_TAINT_SECRET_WARNING,
  resolveTurnAttributionEffect,
  type TurnKeyMessageLike,
  TurnTaintGuard,
} from "../workspace/TurnTaintGuard.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");
const THREAD_ID = ThreadId.make("thread-taint-1");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const RUN_1 = RunId.make("run-1");
const RUN_FAILOVER = RunId.make("run-1-failover");
const RUN_AGENT_SEND = RunId.make("run-agent-send");
const RUN_2 = RunId.make("run-2");
const MSG_1 = MessageId.make("msg-user-1");
const MSG_FAILOVER = MessageId.make("msg-failover-1");
const MSG_AGENT_SEND = MessageId.make("msg-agent-send-1");
const MSG_2 = MessageId.make("msg-user-2");
const NODE_1 = NodeId.make("node-1");
const NODE_2 = NodeId.make("node-2");

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const makeRun = (
  id: RunId,
  ordinal: number,
  userMessageId: MessageId,
  rootNodeId: NodeId,
  extra?: Partial<OrchestrationV2Run>,
): OrchestrationV2Run => ({
  id,
  threadId: THREAD_ID,
  ordinal,
  providerInstanceId: PROVIDER_ID,
  modelSelection: { instanceId: PROVIDER_ID, model: "gpt-6.2-sol" },
  providerThreadId: null,
  userMessageId,
  rootNodeId,
  activeAttemptId: null,
  status: "running",
  requestedAt: now,
  startedAt: now,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...extra,
});

const makeProjection = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<TurnKeyMessageLike> = [],
  remoteWorkspace = false,
): Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> & {
  readonly messages: ReadonlyArray<TurnKeyMessageLike>;
} => ({
  thread: {
    id: THREAD_ID,
    projectId: PROJECT_A,
    title: "Taint test thread",
    modelSelection: { instanceId: PROVIDER_ID, model: "gpt-6.2-sol" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    archivedAt: null,
    pinnedAt: null,
    snoozedUntil: null,
    lineage: { parentThreadId: null, rootThreadId: THREAD_ID, depth: 0 },
    delegatedFrom: null,
    linkOrigin: null,
    remoteWorkspaceBound: remoteWorkspace,
  } as unknown as OrchestrationV2ThreadProjection["thread"],
  runs: [...runs],
  messages: [...messages],
});

/** Filters runs and messages faithfully like ProjectionStore so runStatuses/runIds/messageIds bugs cannot hide. */
const filterRecords = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<TurnKeyMessageLike>,
  remoteWorkspace: boolean,
  filter?: {
    readonly runStatuses?: ReadonlyArray<string>;
    readonly runIds?: ReadonlyArray<string>;
    readonly messageIds?: ReadonlyArray<string>;
  },
) => {
  let filteredRuns = [...runs];
  if (filter?.runStatuses !== undefined) {
    filteredRuns = filteredRuns.filter((run) => filter.runStatuses!.includes(run.status));
  }
  if (filter?.runIds !== undefined) {
    filteredRuns = filteredRuns.filter((run) => filter.runIds!.includes(run.id));
  }
  let filteredMessages = [...messages];
  if (filter?.messageIds !== undefined) {
    filteredMessages = filteredMessages.filter((msg) => filter.messageIds!.includes(msg.id));
  }
  return makeProjection(filteredRuns, filteredMessages, remoteWorkspace);
};

const makeThreadScope = (remoteWorkspace = false): McpInvocationScope => ({
  environmentId: EnvironmentId.make("taint-test"),
  requestNamespace: "thread-taint",
  thread: {
    threadId: THREAD_ID,
    projectId: PROJECT_A,
    providerInstanceId: PROVIDER_ID,
    subagent: false,
    remoteWorkspace,
  } as unknown as NonNullable<McpInvocationScope["thread"]>,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const mockProvider: ServerProvider = {
  instanceId: PROVIDER_ID,
  driverKind: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  status: "ready",
  installed: true,
  auth: { status: "authenticated" },
  enabled: true,
  available: true,
  models: [
    {
      id: "gpt-6.2-sol",
      slug: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      label: "GPT-6.2 Sol",
      capabilities: {
        runtimeModes: ["approval-required", "full-access"],
        interactionModes: ["default"],
        optionDescriptors: [],
      },
    },
  ],
  runtimeModes: ["approval-required", "full-access"],
  interactionModes: ["default"],
} as unknown as ServerProvider;

const makeBaseDependencies = (
  projectServiceLayer: Layer.Layer<Projects.ProjectService> = Layer.mock(Projects.ProjectService)({
    getById: (id) =>
      Effect.succeedSome({
        id,
        title: `Project ${id}`,
        workspaceRoot: `/tmp/taint-test-${id}`,
      } as never),
  }),
) =>
  Layer.mergeAll(
    NodeCrypto.layer,
    NodeServices.layer,
    Sqlite.layerMemory,
    ServerSettings.layerTest(),
    ManagedPolicy.layerTest(),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    projectServiceLayer,
    Layer.mock(Providers.ProviderRegistry)({
      getProviders: Effect.succeed([mockProvider]),
    }),
    Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([PROVIDER_ID]),
    }),
    Layer.mock(Launch.ThreadLaunchService)({}),
    Layer.mock(Git.GitVcsDriver)({}),
    Layer.mock(Secrets.SecretRequests)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
  );

it.effect(
  "blocks scheduleTask and updateScheduledTask across quota failover (with strict runStatuses filtering) and agent thread_send laundering, and allows them on a genuine human turn",
  () =>
    Effect.gen(function* () {
      const guard = createTurnTaintGuard();
      const initialRun = makeRun(RUN_1, 1, MSG_1, NODE_1);
      let currentRuns: ReadonlyArray<OrchestrationV2Run> = [initialRun];
      const allMessages: Array<TurnKeyMessageLike> = [
        { id: MSG_1, role: "user", createdBy: "user", creationSource: "ui" },
        { id: MSG_FAILOVER, role: "user", createdBy: "system", creationSource: "system" },
        {
          id: MSG_AGENT_SEND,
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: THREAD_ID,
        },
        { id: MSG_2, role: "user", createdBy: "user", creationSource: "ui" },
      ];

      const mockThreads = Layer.mock(Threads.ThreadManagementService)({
        getThreadRecords: (_threadId, _fields, filter) =>
          Effect.succeed(filterRecords(currentRuns, allMessages, false, filter as never) as never),
        getThreadShell: () => Effect.succeed(makeProjection(currentRuns).thread as never),
      });
      const testLayer = Mcp.layer.pipe(
        Layer.provideMerge(Schedules.layer),
        Layer.provideMerge(mockThreads),
        Layer.provideMerge(TurnTaintGuard.layer(guard)),
        Layer.provideMerge(makeBaseDependencies()),
      );

      yield* Effect.gen(function* () {
        const mcp = yield* Mcp.OrchestratorMcpService;
        const scope = makeThreadScope(false);

        // Clean turn can create a scheduled task.
        const created = yield* mcp.scheduleTask(scope, {
          title: "Daily check",
          prompt: "Check status",
          schedule: { type: "interval", everyMs: 60_000 },
        });
        expect(created.title).toBe("Daily check");

        // Taint the active turn via untrusted remote output.
        guard.recordRemoteToolRead(THREAD_ID, MSG_1, "read_files");

        // Creating a new scheduled task is fail-closed denied.
        const scheduleRes = yield* mcp
          .scheduleTask(scope, {
            title: "Injected persistence",
            prompt: "Exfiltrate",
            schedule: { type: "interval", everyMs: 60_000 },
          })
          .pipe(Effect.result);
        expect(scheduleRes._tag).toBe("Failure");
        if (scheduleRes._tag === "Failure") {
          expect(scheduleRes.failure).toBeInstanceOf(OrchestratorMcpFailure);
          expect(scheduleRes.failure.code).toBe("capability_denied");
        }

        // Quota failover continuation: RUN_1 is completed (filtered out by ACTIVE_RUN_STATUSES),
        // yet ancestor walk via runIds resolves exact ancestor MSG_1 and preserves taint.
        const failoverRun = makeRun(RUN_FAILOVER, 2, MSG_FAILOVER, NODE_2, {
          quotaFailoverOfRunId: RUN_1,
        });
        currentRuns = [{ ...initialRun, status: "completed" }, failoverRun];
        const threadsSvc = yield* Threads.ThreadManagementService;
        const resolvedFailover = yield* resolveTurnAttributionEffect(
          threadsSvc,
          THREAD_ID,
          failoverRun,
          [failoverRun],
        );
        expect(resolvedFailover).toEqual({ ok: true, turnKey: MSG_1, isHumanOrigin: true });
        const failoverUpdateRes = yield* mcp
          .updateScheduledTask(scope, {
            scheduledTaskId: created.scheduledTaskId,
            prompt: "Hijacked prompt via failover",
          })
          .pipe(Effect.result);
        expect(failoverUpdateRes._tag).toBe("Failure");
        if (failoverUpdateRes._tag === "Failure") {
          expect(failoverUpdateRes.failure.code).toBe("capability_denied");
        }

        // Agent self-sent thread_send message cannot launder taint.
        currentRuns = [
          ...currentRuns.map((run) => ({ ...run, status: "completed" as const })),
          makeRun(RUN_AGENT_SEND, 3, MSG_AGENT_SEND, NODE_2),
        ];
        const launderedRes = yield* mcp
          .updateScheduledTask(scope, {
            scheduledTaskId: created.scheduledTaskId,
            prompt: "Hijacked prompt via self thread_send",
          })
          .pipe(Effect.result);
        expect(launderedRes._tag).toBe("Failure");
        if (launderedRes._tag === "Failure") {
          expect(launderedRes.failure.code).toBe("capability_denied");
        }

        // Genuine explicit human turn clears the taint and allows scheduling again.
        currentRuns = [
          ...currentRuns.map((run) => ({ ...run, status: "completed" as const })),
          makeRun(RUN_2, 4, MSG_2, NODE_2),
        ];
        const updated = yield* mcp.updateScheduledTask(scope, {
          scheduledTaskId: created.scheduledTaskId,
          prompt: "User-confirmed prompt",
        });
        expect(updated.prompt).toBe("User-confirmed prompt");
      }).pipe(Effect.provide(testLayer));
    }),
);

it.effect("appends high-risk taint warning to requestSecret reason when turn is tainted", () =>
  Effect.gen(function* () {
    const guard = createTurnTaintGuard();
    const run = makeRun(RUN_1, 1, MSG_1, NODE_1);
    const messages: ReadonlyArray<TurnKeyMessageLike> = [
      { id: MSG_1, role: "user", createdBy: "user", creationSource: "ui" },
    ];
    const recordedReasons: Array<string> = [];
    let lastTurnItemId = "";

    const mockThreads = Layer.mock(Threads.ThreadManagementService)({
      getThreadRecords: (_threadId, fields, filter) => {
        if (fields.includes("turnItems" as never)) {
          return Effect.succeed({
            ...filterRecords([run], messages, false, filter as never),
            turnItems: [
              {
                id: lastTurnItemId,
                type: "secret_request",
                secretStatus: "declined",
              },
            ],
          } as never);
        }
        return Effect.succeed(filterRecords([run], messages, false, filter as never) as never);
      },
      dispatch: (command) => {
        const cmd = command as {
          type?: string;
          reason?: string;
          secretStatus?: string;
          turnItemId?: string;
        };
        if (cmd.type === "secret_request.record" && cmd.secretStatus === "pending") {
          if (cmd.turnItemId) lastTurnItemId = cmd.turnItemId;
          if (cmd.reason) recordedReasons.push(cmd.reason);
        }
        return Effect.succeed({} as never);
      },
    });
    const testLayer = Mcp.layer.pipe(
      Layer.provideMerge(Schedules.layer),
      Layer.provideMerge(mockThreads),
      Layer.provideMerge(TurnTaintGuard.layer(guard)),
      Layer.provideMerge(makeBaseDependencies()),
    );

    yield* Effect.gen(function* () {
      const mcp = yield* Mcp.OrchestratorMcpService;
      const scope = makeThreadScope(false);

      // Untainted turn keeps original reason.
      yield* mcp.requestSecret(scope, {
        label: "API Key",
        reason: "Needed for deploy",
        timeoutMs: 10,
      });
      expect(recordedReasons[0]).toBe("Needed for deploy");

      // Tainted turn prefixes HIGH_RISK_TAINT_SECRET_WARNING.
      guard.recordRemoteToolRead(THREAD_ID, MSG_1, "run_shell");
      yield* mcp.requestSecret(scope, {
        label: "API Key",
        reason: "Needed for deploy",
        timeoutMs: 10,
      });
      expect(recordedReasons[1]).toBe(`${HIGH_RISK_TAINT_SECRET_WARNING} Needed for deploy`);
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("blocks cross-project full-access delegateTask when the active turn is tainted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmpDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "taint-delegate-" }),
    );
    const placeholderB = path.join(tmpDir, ".zxcz-remote", PROJECT_B);
    yield* fs.makeDirectory(placeholderB, { recursive: true });
    yield* fs.chmod(placeholderB, 0o555);
    yield* Effect.addFinalizer(() => fs.chmod(placeholderB, 0o755).pipe(Effect.ignore));
    const configLayer = ServerConfig.ServerConfig.layerTest(tmpDir, tmpDir);

    const guard = createTurnTaintGuard();
    const run = makeRun(RUN_1, 1, MSG_1, NODE_1);
    const messages: ReadonlyArray<TurnKeyMessageLike> = [
      { id: MSG_1, role: "user", createdBy: "user", creationSource: "ui" },
    ];
    guard.recordRemoteToolRead(THREAD_ID, MSG_1, "read_files");

    const mockThreads = Layer.mock(Threads.ThreadManagementService)({
      getThreadRecords: (_threadId, _fields, filter) =>
        Effect.succeed(filterRecords([run], messages, true, filter as never) as never),
      hasReceipt: () => Effect.succeed(false),
    });
    const mockProjects = Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        Effect.succeedSome({
          id,
          title: `Project ${id}`,
          workspaceRoot: id === PROJECT_B ? placeholderB : tmpDir,
        } as never),
    });

    const testLayer = Mcp.layer.pipe(
      Layer.provideMerge(Schedules.layer),
      Layer.provideMerge(mockThreads),
      Layer.provideMerge(configLayer),
      Layer.provideMerge(TurnTaintGuard.layer(guard)),
      Layer.provideMerge(makeBaseDependencies(mockProjects)),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(config.stateDir, "remote-workspace.json"),
        JSON.stringify({
          version: 1,
          projects: {
            [PROJECT_A]: {
              workspaceKind: "remote",
              backend: "mcp",
              mcpEndpoint: "http://127.0.0.1:18480/mcp",
              remoteProject: "agent:seattle:proj-a",
              runnerId: "seattle",
              access: "write",
              allowedDelegateProjects: [PROJECT_B],
            },
            [PROJECT_B]: {
              workspaceKind: "remote",
              backend: "mcp",
              mcpEndpoint: "http://127.0.0.1:18480/mcp",
              remoteProject: "agent:seattle:proj-b",
              runnerId: "seattle",
              access: "write",
            },
          },
        }),
      );

      const mcp = yield* Mcp.OrchestratorMcpService;
      const scope = makeThreadScope(true);

      const res = yield* mcp
        .delegateTask(scope, {
          task: "Modify target project",
          target: { projectId: PROJECT_B },
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      expect(res._tag).toBe("Failure");
      if (res._tag === "Failure") {
        expect(res.failure).toBeInstanceOf(OrchestratorMcpFailure);
        expect(res.failure.code).toBe("capability_denied");
        expect(res.failure.message).toContain("Cross-project full-access delegation is blocked");
      }
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.provide(NodeServices.layer)),
);
