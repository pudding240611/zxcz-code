import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import { Tool, Toolkit } from "effect/ai";
import * as Sink from "effect/Sink";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { EnvironmentId } from "@t3tools/contracts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { readThread } from "../mcp/threadAccess.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  delegateTargetDigest,
  isAllowedDelegateProject,
  normalizedBinding,
  prepareRemote,
  RemoteRoutes,
  selectBinding,
  type RemoteBinding,
} from "./RemoteBinding.ts";
import {
  makeFileBackedRemoteRoutesPersistence,
  type PersistedUnsettledRemoteWorkspace,
} from "./RemotePersistence.ts";

const ENDPOINT = "http://127.0.0.1:18480/mcp";
const OTHER_ENDPOINT = "http://127.0.0.1:18481/mcp";
const UMBRELLA_ID = ProjectId.make("umbrella-ws");
const SUB_A_ID = ProjectId.make("sub-repo-a");
const SUB_B_ID = ProjectId.make("sub-repo-b");
const UNLISTED_ID = ProjectId.make("sub-repo-unlisted");
const LOCAL_ID = ProjectId.make("local-hub-repo");

const UMBRELLA_BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: ENDPOINT,
  remoteProject: "agent:seattle:umbrella",
  runnerId: "seattle",
  access: "write",
  allowedDelegateProjects: [SUB_A_ID, SUB_B_ID],
};

const SUB_A_BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: ENDPOINT,
  remoteProject: "agent:seattle:sub-a",
  runnerId: "seattle",
  access: "write",
};

const SUB_B_BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: ENDPOINT,
  remoteProject: "agent:seattle:sub-b",
  runnerId: "seattle",
  access: "write",
};

const UNLISTED_BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: ENDPOINT,
  remoteProject: "agent:seattle:unlisted",
  runnerId: "seattle",
  access: "write",
};

describe("RemoteBinding allowlisted cross-project delegation", () => {
  it("validates allowedDelegateProjects in normalizedBinding and isAllowedDelegateProject fail-closed", () => {
    expect(normalizedBinding(UMBRELLA_BINDING)).toEqual(UMBRELLA_BINDING);
    expect(
      normalizedBinding({
        ...UMBRELLA_BINDING,
        allowedDelegateProjects: ["../escape"],
      }),
    ).toBeUndefined();
    expect(
      normalizedBinding({
        ...UMBRELLA_BINDING,
        allowedDelegateProjects: Array.from({ length: 65 }, (_, i) => `proj-${i}`),
      }),
    ).toBeUndefined();

    const projects: Record<string, unknown> = {
      [UMBRELLA_ID]: UMBRELLA_BINDING,
      [SUB_A_ID]: SUB_A_BINDING,
      [SUB_B_ID]: SUB_B_BINDING,
      [UNLISTED_ID]: UNLISTED_BINDING,
      "other-runner": {
        ...SUB_A_BINDING,
        runnerId: "tokyo",
        remoteProject: "agent:tokyo:sub-a",
      },
      "other-endpoint": {
        ...SUB_A_BINDING,
        mcpEndpoint: OTHER_ENDPOINT,
        remoteProject: "agent:seattle:other-ep",
      },
      "same-remote-project": {
        ...SUB_A_BINDING,
        remoteProject: UMBRELLA_BINDING.remoteProject,
      },
      "retired-target": {
        workspaceKind: "remote",
        backend: "legacy-webcodex",
      },
    };

    expect(isAllowedDelegateProject(projects, UMBRELLA_ID, SUB_A_ID)).toBe(true);
    expect(isAllowedDelegateProject(projects, UMBRELLA_ID, SUB_B_ID)).toBe(true);
    expect(isAllowedDelegateProject(projects, UMBRELLA_ID, UMBRELLA_ID)).toBe(false);
    expect(isAllowedDelegateProject(projects, UMBRELLA_ID, UNLISTED_ID)).toBe(false);
    expect(isAllowedDelegateProject(projects, UMBRELLA_ID, LOCAL_ID)).toBe(false);

    const broadParent: Record<string, unknown> = {
      ...projects,
      [UMBRELLA_ID]: {
        ...UMBRELLA_BINDING,
        allowedDelegateProjects: [
          LOCAL_ID,
          "other-runner",
          "other-endpoint",
          "same-remote-project",
          "retired-target",
        ],
      },
    };
    expect(isAllowedDelegateProject(broadParent, UMBRELLA_ID, LOCAL_ID)).toBe(false);
    expect(isAllowedDelegateProject(broadParent, UMBRELLA_ID, ProjectId.make("other-runner"))).toBe(
      false,
    );
    expect(
      isAllowedDelegateProject(broadParent, UMBRELLA_ID, ProjectId.make("other-endpoint")),
    ).toBe(false);
    expect(
      isAllowedDelegateProject(broadParent, UMBRELLA_ID, ProjectId.make("same-remote-project")),
    ).toBe(false);
    expect(
      isAllowedDelegateProject(broadParent, UMBRELLA_ID, ProjectId.make("retired-target")),
    ).toBe(false);
  });

  it("enforces selectBinding fail-closed rules and requireRemote prevents native fallback", () => {
    const projects: Record<string, unknown> = {
      [UMBRELLA_ID]: UMBRELLA_BINDING,
      [SUB_A_ID]: SUB_A_BINDING,
      [UNLISTED_ID]: UNLISTED_BINDING,
    };
    const subACwd = `/srv/.zxcz-remote/${SUB_A_ID}`;
    const unlistedCwd = `/srv/.zxcz-remote/${UNLISTED_ID}`;

    // Allowed when explicitly flagged as cross-project delegate from allowlisted parent with durable digest.
    expect(
      selectBinding(projects, SUB_A_ID, UMBRELLA_ID, subACwd, false, {
        allowCrossProjectDelegate: true,
        expectedDelegateTargetDigest: delegateTargetDigest(SUB_A_BINDING),
        requireRemote: true,
      }),
    ).toEqual(SUB_A_BINDING);

    // Rejected fail-closed when cross-project delegate lacks a persisted target digest.
    expect(() =>
      selectBinding(projects, SUB_A_ID, UMBRELLA_ID, subACwd, false, {
        allowCrossProjectDelegate: true,
        requireRemote: true,
      }),
    ).toThrow("Remote target mismatch");

    // Rejected without allowCrossProjectDelegate (e.g., non-top-level or peer parent).
    expect(() => selectBinding(projects, SUB_A_ID, UMBRELLA_ID, subACwd, false)).toThrow(
      "Remote target mismatch",
    );

    // Rejected for cross-hub delegatedFrom threads.
    expect(() =>
      selectBinding(projects, SUB_A_ID, UMBRELLA_ID, subACwd, false, {
        delegated: true,
        allowCrossProjectDelegate: true,
      }),
    ).toThrow("Remote target mismatch");

    // Rejected for unlisted remote project and local hub project.
    expect(() =>
      selectBinding(projects, UNLISTED_ID, UMBRELLA_ID, unlistedCwd, false, {
        allowCrossProjectDelegate: true,
      }),
    ).toThrow("Remote target mismatch");
    expect(() =>
      selectBinding(projects, LOCAL_ID, UMBRELLA_ID, "/home/dev/local-repo", false, {
        allowCrossProjectDelegate: true,
      }),
    ).toThrow("Remote target mismatch");

    // Permanently remote-bound thread never falls back to native even if config is removed and cwd changed.
    expect(() =>
      selectBinding({}, SUB_A_ID, UMBRELLA_ID, "/home/dev/local-checkout", false, {
        allowCrossProjectDelegate: true,
        requireRemote: true,
      }),
    ).toThrow("Remote target mismatch");
    expect(() =>
      selectBinding({}, SUB_A_ID, null, "/home/dev/local-checkout", false, {
        requireRemote: true,
      }),
    ).toThrow("Missing remote binding");
  });

  it("grants concurrent independent write locks to 2 target projects without handing off parent lock, and isolates stop/reconcile cleanup", async () => {
    const routes = new RemoteRoutes();
    const parentThread = ThreadId.make("thread-umbrella");
    const childA = ThreadId.make("thread-child-a");
    const childA2 = ThreadId.make("thread-child-a-second");
    const childB = ThreadId.make("thread-child-b");

    const makeProxy = (pending = false) => {
      let hasPending = pending;
      return {
        proxy: {
          handle: async () => ({ ok: true }),
          close: () => {},
          hasPendingStopWork: () => hasPending,
          stopJobs: async () => {
            hasPending = false;
            return { attempted: true, confirmed: true, stoppedJobIds: [] };
          },
          exportPendingState: () => ({
            activeJobIds: hasPending ? ["wc_job_a_1"] : [],
            uncertainExecute: false,
          }),
        },
        setPending: (next: boolean) => {
          hasPending = next;
        },
      };
    };

    const releaseParent = routes.bind(
      parentThread,
      UMBRELLA_BINDING,
      makeProxy().proxy,
      RunId.make("run-umbrella"),
      { projectId: UMBRELLA_ID, cwd: `/srv/.zxcz-remote/${UMBRELLA_ID}` },
    );

    // Two concurrent writable children in distinct allowlisted target projects.
    const proxyA = makeProxy();
    const releaseA = routes.bind(childA, SUB_A_BINDING, proxyA.proxy, RunId.make("run-a"), {
      projectId: SUB_A_ID,
      cwd: `/srv/.zxcz-remote/${SUB_A_ID}`,
    });
    const proxyB = makeProxy();
    const releaseB = routes.bind(childB, SUB_B_BINDING, proxyB.proxy, RunId.make("run-b"), {
      projectId: SUB_B_ID,
      cwd: `/srv/.zxcz-remote/${SUB_B_ID}`,
    });

    // Parent lock is NOT handed off; each project holds its own writer lock.
    expect(routes.isWriteHandedOff(parentThread)).toBe(false);
    expect(routes.getWriterLockHolder(parentThread)).toBe(parentThread);
    expect(routes.getWriterLockHolder(childA)).toBe(childA);
    expect(routes.getWriterLockHolder(childB)).toBe(childB);

    // Second concurrent writer on sub-a is blocked fail-closed.
    expect(() =>
      routes.bind(childA2, SUB_A_BINDING, makeProxy().proxy, RunId.make("run-a2"), {
        projectId: SUB_A_ID,
        cwd: `/srv/.zxcz-remote/${SUB_A_ID}`,
      }),
    ).toThrow("Remote workspace busy");

    // Unsettled exit on childA holds only sub-a's lock; childB and parent release cleanly.
    proxyA.setPending(true);
    releaseA();
    expect(routes.getWriterLockHolder(childA)).toBe(childA);
    expect(routes.getWriterLockHolder(parentThread)).toBe(parentThread);

    releaseB();
    expect(routes.getWriterLockHolder(childB)).toBeNull();
    // sub-b is immediately free for another writer.
    const releaseB2 = routes.bind(
      ThreadId.make("thread-child-b-2"),
      SUB_B_BINDING,
      makeProxy().proxy,
      RunId.make("run-b2"),
      { projectId: SUB_B_ID, cwd: `/srv/.zxcz-remote/${SUB_B_ID}` },
    );
    releaseB2();

    // Reconciling/stopping childA releases sub-a's lock while parent lock remains intact.
    const stopA = await routes.prepareStop(childA);
    expect(stopA.confirmed).toBe(true);
    expect(routes.getWriterLockHolder(childA)).toBeNull();
    expect(routes.getWriterLockHolder(parentThread)).toBe(parentThread);
    releaseParent();
  });

  effectIt.effect(
    "persists and reconciles unsettled childA across restart without affecting umbrella lock",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "remote-xproj-persist-" }),
        );
        const persistence = makeFileBackedRemoteRoutesPersistence({ stateDir: baseDir });
        const childA = ThreadId.make("thread-persist-child-a");
        const parentThread = ThreadId.make("thread-persist-parent");

        const routes1 = new RemoteRoutes({ persistence });
        yield* Effect.promise(() => routes1.loadPersistedState());
        const relParent = routes1.bind(parentThread, UMBRELLA_BINDING, {
          handle: async () => ({}),
          close: () => {},
          hasPendingStopWork: () => false,
        });
        const relChildA = routes1.bind(
          childA,
          SUB_A_BINDING,
          {
            handle: async () => ({}),
            close: () => {},
            hasPendingStopWork: () => true,
            exportPendingState: () => ({
              activeJobIds: ["wc_job_persist_1"],
              uncertainExecute: false,
            }),
          },
          RunId.make("run-persist-a"),
          { projectId: SUB_A_ID, cwd: `/srv/.zxcz-remote/${SUB_A_ID}` },
        );
        relParent();
        relChildA();
        yield* Effect.promise(() => routes1.flushPersistence());
        routes1.closePersistence();

        // Simulate restart: only childA is unsettled; umbrella is free.
        let reconciledRecord: PersistedUnsettledRemoteWorkspace | undefined;
        const routes2 = new RemoteRoutes({
          persistence,
          connectPersisted: async (record) => {
            reconciledRecord = record;
            let pending = true;
            return {
              handle: async () => ({}),
              close: () => {},
              hasPendingStopWork: () => pending,
              reconcilePendingWork: async () => {
                pending = false;
                return { attempted: true, confirmed: true, stoppedJobIds: ["wc_job_persist_1"] };
              },
              exportPendingState: () => ({ activeJobIds: [], uncertainExecute: false }),
            };
          },
        });
        yield* Effect.promise(() => routes2.loadPersistedState());
        expect(routes2.needsReconcile(childA)).toBe(true);
        // Umbrella can bind immediately while sub-a stays locked until reconciled.
        const relParent2 = routes2.bind(parentThread, UMBRELLA_BINDING, {
          handle: async () => ({}),
          close: () => {},
        });
        expect(() =>
          routes2.bind(ThreadId.make("thread-sub-a-new"), SUB_A_BINDING, {
            handle: async () => ({}),
            close: () => {},
          }),
        ).toThrow(/unsettled remote work/i);

        const summary = yield* Effect.promise(() => routes2.reconcilePersisted());
        expect(summary).toEqual({ reconciled: 1, confirmed: 1, unconfirmed: 0 });
        expect(reconciledRecord?.projectId).toBe(SUB_A_ID);
        expect(reconciledRecord?.binding.remoteProject).toBe(SUB_A_BINDING.remoteProject);

        const relSubAAfter = routes2.bind(ThreadId.make("thread-sub-a-after"), SUB_A_BINDING, {
          handle: async () => ({}),
          close: () => {},
        });
        relSubAAfter();
        relParent2();
        yield* Effect.promise(() => routes2.flushPersistence());
        routes2.closePersistence();
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "isolates bearer tokens strictly per project between umbrella parent and delegated child",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "remote-xproj-tokens-" }),
        );
        const umbrellaCwd = path.join(baseDir, ".zxcz-remote", UMBRELLA_ID);
        const subACwd = path.join(baseDir, ".zxcz-remote", SUB_A_ID);
        const subBCwd = path.join(baseDir, ".zxcz-remote", SUB_B_ID);
        const configLayer = ServerConfig.layerTest(baseDir, { prefix: "xproj-tok-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        );
        const seenAuthHeaders: Array<{ readonly project: string | null; readonly auth: string }> =
          [];
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (
          _url: unknown,
          init?: RequestInit,
        ) => {
          const headers = new Headers(init?.headers);
          const req = JSON.parse(String(init?.body)) as { id?: number; method: string };
          if (req.method === "initialize") {
            expect(headers.get("x-zxcz-mcp-project")).toBe(headers.get("x-webcodex-mcp-project"));
            seenAuthHeaders.push({
              project: headers.get("x-zxcz-mcp-project"),
              auth: headers.get("authorization") ?? "",
            });
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
                  },
                },
              },
              { headers: { "mcp-session-id": "sess-tok" } },
            );
          }
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                tools: [
                  {
                    name: "list_project_files",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, path: { type: "string" } },
                      required: ["project"],
                    },
                  },
                  {
                    name: "read_files",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, paths: { type: "array" } },
                      required: ["project"],
                    },
                  },
                  {
                    name: "list_jobs",
                    inputSchema: {
                      type: "object",
                      properties: {
                        project: { type: "string" },
                        status: { type: "string" },
                        limit: { type: "integer" },
                      },
                      required: ["project"],
                    },
                  },
                  {
                    name: "fence_execution_requests",
                    inputSchema: {
                      type: "object",
                      properties: {
                        project: { type: "string" },
                        items: { type: "array" },
                      },
                      required: ["project", "items"],
                    },
                  },
                ],
              },
            });
          }
          return Response.json({ jsonrpc: "2.0", id: req.id, result: {} });
        }) as never);

        try {
          yield* Effect.gen(function* () {
            const { secretsDir } = yield* ServerConfig.ServerConfig;
            yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
            for (const dir of [umbrellaCwd, subACwd, subBCwd]) {
              yield* fs.makeDirectory(dir, { recursive: true });
              yield* fs.chmod(dir, 0o555);
            }
            const writeToken = (id: ProjectId, value: string) =>
              Effect.gen(function* () {
                const file = path.join(secretsDir, `workspace-${id}.token`);
                yield* fs.writeFileString(file, value);
                yield* fs.chmod(file, 0o600);
              });
            yield* writeToken(UMBRELLA_ID, "umbrella-secret-token");
            yield* writeToken(SUB_A_ID, "sub-a-secret-token");
            // Intentionally omit workspace-sub-repo-b.token to verify fail-closed isolation.

            const parentProxy = yield* prepareRemote(UMBRELLA_BINDING, umbrellaCwd, UMBRELLA_ID);
            const childAProxy = yield* prepareRemote(SUB_A_BINDING, subACwd, SUB_A_ID);
            const childBResult = yield* prepareRemote(SUB_B_BINDING, subBCwd, SUB_B_ID).pipe(
              Effect.result,
            );
            parentProxy.close();
            childAProxy.close();

            expect(childBResult._tag).toBe("Failure");
            expect(seenAuthHeaders).toEqual([
              { project: UMBRELLA_BINDING.remoteProject, auth: "Bearer umbrella-secret-token" },
              { project: SUB_A_BINDING.remoteProject, auth: "Bearer sub-a-secret-token" },
            ]);
          }).pipe(
            Effect.ensuring(
              Effect.forEach([umbrellaCwd, subACwd, subBCwd], (dir) =>
                fs.chmod(dir, 0o755).pipe(Effect.ignore),
              ),
            ),
            Effect.provide(configLayer),
          );
        } finally {
          fetchSpy.mockRestore();
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("MCP & Orchestrator allowlisted cross-project delegation", () => {
  effectIt.effect(
    "delegates to allowlisted remote target projects, enforces target enablement, blocks unlisted/local/transitive/WS calls, and handles idempotent retries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "remote-xproj-orch-" }),
        );
        const umbrellaCwd = path.join(baseDir, ".zxcz-remote", UMBRELLA_ID);
        const subACwd = path.join(baseDir, ".zxcz-remote", SUB_A_ID);
        const subBCwd = path.join(baseDir, ".zxcz-remote", SUB_B_ID);
        const unlistedCwd = path.join(baseDir, ".zxcz-remote", UNLISTED_ID);
        const localCwd = path.join(baseDir, "local-checkout");

        const configLayer = ServerConfig.layerTest(baseDir, { prefix: "xproj-orch-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        );

        const instanceId = ProviderInstanceId.make("codex");
        const driver = ProviderDriverKind.make("codex");
        const modelSelection = { instanceId, model: "gpt-6.2-sol" };
        const adapter = {
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("No provider process needed"),
        } as ProviderAdapter.ProviderAdapterV2["Service"];

        const providerSnapshot: ServerProvider = {
          instanceId,
          driver,
          displayName: "Codex",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" }],
        } as unknown as ServerProvider;

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          yield* fs.makeDirectory(stateDir, { recursive: true });
          for (const dir of [umbrellaCwd, subACwd, subBCwd, unlistedCwd]) {
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.chmod(dir, 0o555);
          }
          yield* fs.makeDirectory(localCwd, { recursive: true });

          const bindingFile = path.join(stateDir, "remote-workspace.json");
          const writeBindings = (projects: Record<string, unknown>) =>
            fs.writeFileString(bindingFile, JSON.stringify({ projects }));

          yield* writeBindings({
            [UMBRELLA_ID]: {
              ...UMBRELLA_BINDING,
              allowedDelegateProjects: [SUB_A_ID, SUB_B_ID, LOCAL_ID],
            },
            [SUB_A_ID]: {
              ...SUB_A_BINDING,
              allowedDelegateProjects: [SUB_B_ID],
            },
            [SUB_B_ID]: SUB_B_BINDING,
            [UNLISTED_ID]: UNLISTED_BINDING,
          });

          const projectRows = new Map<
            ProjectId,
            {
              readonly id: ProjectId;
              readonly projectId: ProjectId;
              readonly title: string;
              readonly workspaceRoot: string;
              readonly deletedAt: null;
            }
          >([
            [
              UMBRELLA_ID,
              {
                id: UMBRELLA_ID,
                projectId: UMBRELLA_ID,
                title: "Umbrella",
                workspaceRoot: umbrellaCwd,
                deletedAt: null,
              },
            ],
            [
              SUB_A_ID,
              {
                id: SUB_A_ID,
                projectId: SUB_A_ID,
                title: "Sub A",
                workspaceRoot: subACwd,
                deletedAt: null,
              },
            ],
            [
              SUB_B_ID,
              {
                id: SUB_B_ID,
                projectId: SUB_B_ID,
                title: "Sub B",
                workspaceRoot: subBCwd,
                deletedAt: null,
              },
            ],
            [
              UNLISTED_ID,
              {
                id: UNLISTED_ID,
                projectId: UNLISTED_ID,
                title: "Unlisted",
                workspaceRoot: unlistedCwd,
                deletedAt: null,
              },
            ],
            [
              LOCAL_ID,
              {
                id: LOCAL_ID,
                projectId: LOCAL_ID,
                title: "Local Hub",
                workspaceRoot: localCwd,
                deletedAt: null,
              },
            ],
          ]);

          const layerDb = SqlitePersistence.layerMemory;
          const layerSettings = ServerSettings.layerTest({
            projectSettingsOverrides: {
              [SUB_B_ID]: { providerInstances: { [instanceId]: { enabled: true } } },
            },
          });
          const layerProjects = Layer.mock(ProjectService.ProjectService)({
            getById: (id) => Effect.succeed(Option.fromNullishOr(projectRows.get(id) as never)),
          });
          const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDb));
          const layerHarness = ProviderReplayHarness.layerWithRegistry(
            { name: "remote-xproj-delegation" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            { databaseLayer: layerDb, runEffectWorker: false },
          ).pipe(Layer.provide(configLayer));

          const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
          const layerThreadManagement = ThreadManagementService.layer.pipe(
            Layer.provide(layerHarness),
            Layer.provide(layerDb),
            Layer.provide(layerReceipts),
            Layer.provide(layerSettings),
            Layer.provide(layerProjects),
          );

          const layerMcp = OrchestratorMcpService.layer.pipe(
            Layer.provide(SecureRandom.layerWebCrypto),
            Layer.provide(layerThreadManagement),
            Layer.provide(layerHarness),
            Layer.provide(configLayer),
            Layer.provide(layerProjects),
            Layer.provide(layerSettings),
            Layer.provide(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([providerSnapshot]),
                refreshInstance: () => Effect.succeed([providerSnapshot]),
              }),
            ),
            Layer.provide(ProviderAdapterRegistry.layerFromAdapters([adapter])),
            Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
            Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
            Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
            Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
            Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
          );

          const testLayer = Layer.mergeAll(
            layerDb,
            layerProjectStore,
            ProjectionStore.layer.pipe(Layer.provide(layerDb)),
            layerSettings,
            layerHarness,
            layerThreadManagement,
            layerMcp,
          );

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const liveRoutes = new RemoteRoutes();
            (providerSessions as { remoteRoutes?: RemoteRoutes }).remoteRoutes = liveRoutes;
            const projectStore = yield* ProjectStore.ProjectStoreV2;
            const sink = yield* EventSink.EventSinkV2;
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
            const threadManagement = yield* ThreadManagementService.ThreadManagementService;
            const now = yield* DateTime.now;
            const nowIso = DateTime.formatIso(now);

            for (const row of projectRows.values()) {
              yield* projectStore.apply({
                type: "project.created",
                payload: {
                  projectId: row.projectId,
                  title: row.title,
                  workspaceRoot: row.workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              } as never);
            }

            const seedLiveThread = (id: string, projectId: ProjectId) =>
              Effect.gen(function* () {
                const threadId = ThreadId.make(id);
                const runId = RunId.make(`run:${id}`);
                const rootNodeId = NodeId.make(`node:${id}:root`);
                const providerThreadId = ProviderThreadId.make(`pt:${id}`);
                yield* orchestrator.dispatch({
                  type: "thread.create",
                  createdBy: "user",
                  creationSource: "web",
                  commandId: CommandId.make(`cmd:create:${id}`),
                  threadId,
                  projectId,
                  title: id,
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                });
                yield* sink.write({
                  commandId: CommandId.make(`cmd:seed:${id}`),
                  events: [
                    {
                      id: EventId.make(`ev:pt:${id}`),
                      type: "provider-thread.updated",
                      threadId,
                      driver,
                      providerInstanceId: instanceId,
                      occurredAt: now,
                      payload: {
                        id: providerThreadId,
                        driver,
                        providerInstanceId: instanceId,
                        providerSessionId: null,
                        appThreadId: threadId,
                        ownerNodeId: rootNodeId,
                        nativeThreadRef: { driver, nativeId: `nat:${id}`, strength: "strong" },
                        nativeConversationHeadRef: null,
                        status: "active",
                        firstRunOrdinal: 1,
                        lastRunOrdinal: 1,
                        handoffIds: [],
                        forkedFrom: null,
                        createdAt: now,
                        updatedAt: now,
                      },
                    },
                    {
                      id: EventId.make(`ev:node:${id}`),
                      type: "node.updated",
                      threadId,
                      runId,
                      nodeId: rootNodeId,
                      driver,
                      providerInstanceId: instanceId,
                      occurredAt: now,
                      payload: {
                        id: rootNodeId,
                        threadId,
                        runId,
                        parentNodeId: null,
                        rootNodeId,
                        kind: "root_turn",
                        status: "running",
                        countsForRun: true,
                        providerThreadId,
                        providerTurnId: null,
                        nativeItemRef: null,
                        runtimeRequestId: null,
                        checkpointScopeId: null,
                        startedAt: now,
                        completedAt: null,
                      },
                    },
                    {
                      id: EventId.make(`ev:run:${id}`),
                      type: "run.updated",
                      threadId,
                      runId,
                      nodeId: rootNodeId,
                      driver,
                      providerInstanceId: instanceId,
                      occurredAt: now,
                      payload: {
                        id: runId,
                        threadId,
                        ordinal: 1,
                        providerInstanceId: instanceId,
                        modelSelection,
                        providerThreadId,
                        userMessageId: MessageId.make(`msg:${id}`),
                        rootNodeId,
                        activeAttemptId: null,
                        status: "running",
                        requestedAt: now,
                        startedAt: now,
                        completedAt: null,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    },
                  ],
                });
                return { threadId, runId, rootNodeId };
              });

            const umbrella = yield* seedLiveThread("thread:umbrella-parent", UMBRELLA_ID);
            const unrelatedSubA = yield* seedLiveThread("thread:unrelated-sub-a", SUB_A_ID);

            const makeRemoteScope = (
              threadId: ThreadId,
              subagent = false,
            ): McpInvocationContext.McpInvocationScope => ({
              environmentId: EnvironmentId.make("env:hub"),
              issuedAt: 0,
              requestNamespace: "mcp",
              client: undefined,
              capabilities: new Set(["orchestration"]),
              thread: {
                threadId,
                providerSessionId: `sess:${threadId}`,
                providerInstanceId: instanceId,
                remoteWorkspace: true,
                ...(subagent ? { subagent: true } : {}),
              },
            });

            const umbrellaScope = makeRemoteScope(umbrella.threadId);

            // 1. Allowlisted cross-project delegations into subA and subB succeed.
            const taskA = yield* mcp.delegateTask(umbrellaScope, {
              task: "Implement feature in sub-a",
              target: { projectId: SUB_A_ID },
              clientRequestId: "req-sub-a-1",
            });
            const taskB = yield* mcp.delegateTask(umbrellaScope, {
              task: "Implement feature in sub-b",
              target: { projectId: SUB_B_ID },
              clientRequestId: "req-sub-b-1",
            });
            expect(taskA.childThreadId).not.toBeNull();
            expect(taskB.childThreadId).not.toBeNull();
            const childAShell = yield* orchestrator.getThreadShell(taskA.childThreadId!);
            const childBShell = yield* orchestrator.getThreadShell(taskB.childThreadId!);
            expect(childAShell?.projectId).toBe(SUB_A_ID);
            expect(childBShell?.projectId).toBe(SUB_B_ID);
            expect(childAShell?.remoteWorkspaceBound).toBe(true);
            expect(childBShell?.remoteWorkspaceBound).toBe(true);
            expect(childAShell?.branch).toBeNull();
            expect(childAShell?.worktreePath).toBeNull();

            // 2. Unlisted remote project and local hub project are refused fail-closed.
            const unlistedErr = yield* mcp
              .delegateTask(umbrellaScope, {
                task: "Escape to unlisted",
                target: { projectId: UNLISTED_ID },
              })
              .pipe(Effect.flip);
            expect(unlistedErr.code).toBe("capability_denied");
            expect(unlistedErr.message).toContain("allowedDelegateProjects");

            const localErr = yield* mcp
              .delegateTask(umbrellaScope, {
                task: "Escape to local hub",
                target: { projectId: LOCAL_ID },
              })
              .pipe(Effect.flip);
            expect(localErr.code).toBe("capability_denied");

            // 3. Transitive delegation from childA -> subB is refused even though subA lists subB.
            const childAScope = makeRemoteScope(taskA.childThreadId!, true);
            const transitiveErr = yield* mcp
              .delegateTask(childAScope, {
                task: "Transitive hop to sub-b",
                target: { projectId: SUB_B_ID },
              })
              .pipe(Effect.flip);
            expect(transitiveErr.code).toBe("capability_denied");

            // 4. Direct WS-provenance dispatch (createdBy: user, creationSource: web) is refused by Orchestrator.
            const wsBypassErr = yield* orchestrator
              .dispatch({
                type: "delegated_task.request",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make("cmd:ws-bypass"),
                parentThreadId: umbrella.threadId,
                parentRunId: umbrella.runId,
                parentNodeId: umbrella.rootNodeId,
                targetProjectId: SUB_A_ID,
                task: "Bypass via WS",
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
              })
              .pipe(Effect.flip);
            expect(wsBypassErr._tag).toBe("OrchestratorDispatchError");

            // 5. Idempotency: conflicting clientRequestId with another project is rejected;
            // same clientRequestId + same targetProjectId replays even after allowlist revocation.
            const conflictErr = yield* mcp
              .delegateTask(umbrellaScope, {
                task: "Implement feature in sub-a",
                target: { projectId: SUB_B_ID },
                clientRequestId: "req-sub-a-1",
              })
              .pipe(Effect.flip);
            expect(conflictErr.code).toBe("orchestration_error");
            expect(conflictErr.message).toMatch(/conflicting command receipt/i);

            yield* writeBindings({
              [UMBRELLA_ID]: { ...UMBRELLA_BINDING, allowedDelegateProjects: [] },
              [SUB_A_ID]: SUB_A_BINDING,
              [SUB_B_ID]: SUB_B_BINDING,
            });
            const replayedA = yield* mcp.delegateTask(umbrellaScope, {
              task: "Implement feature in sub-a",
              target: { projectId: SUB_A_ID },
              clientRequestId: "req-sub-a-1",
            });
            expect(replayedA.taskId).toBe(taskA.taskId);
            expect(replayedA.childThreadId).toBe(taskA.childThreadId);

            // 6. Parent can read/wait/status/cancel/send/interrupt its cross-project child,
            // cannot read/write unrelated threads in subA, and childA cannot read umbrella parent!
            const parentReadChild = yield* mcp.readThread(umbrellaScope, {
              threadId: taskA.childThreadId!,
            });
            expect(parentReadChild.thread.threadId).toBe(taskA.childThreadId);

            const parentReadUnrelated = yield* mcp
              .readThread(umbrellaScope, { threadId: unrelatedSubA.threadId })
              .pipe(Effect.flip);
            expect(parentReadUnrelated.code).toBe("thread_not_found");

            const childReadParent = yield* mcp
              .readThread(childAScope, { threadId: umbrella.threadId })
              .pipe(Effect.flip);
            expect(childReadParent.code).toBe("thread_not_found");

            const childWaitParent = yield* mcp
              .waitForThread(childAScope, { threadId: umbrella.threadId, timeoutMs: 10 })
              .pipe(Effect.flip);
            expect(childWaitParent.code).toBe("thread_not_found");

            const parentReadViaAccess = yield* readThread(taskA.childThreadId!).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, umbrellaScope),
              Effect.provideService(
                ThreadManagementService.ThreadManagementService,
                threadManagement,
              ),
            );
            expect(parentReadViaAccess.projection.thread.id).toBe(taskA.childThreadId);

            const childReadParentViaAccess = yield* readThread(umbrella.threadId).pipe(
              Effect.flip,
              Effect.provideService(McpInvocationContext.McpInvocationContext, childAScope),
              Effect.provideService(
                ThreadManagementService.ThreadManagementService,
                threadManagement,
              ),
            );
            expect(childReadParentViaAccess.code).toBe("thread_not_found");

            // McpToolAccess.writesThreads: parent -> childA allowed; parent -> unrelatedSubA blocked;
            // childA -> umbrella parent blocked.
            const WriteProbeToolkit = Toolkit.make(
              Tool.make("write_target", {
                parameters: Schema.Struct({ threadId: ThreadId }),
                success: Schema.String,
                failure: OrchestratorMcpFailure,
                failureMode: "return",
                dependencies: [
                  McpInvocationContext.McpInvocationContext,
                  ThreadManagementService.ThreadManagementService,
                ],
              }),
            );
            const writeProbeLayer = McpToolAccess.HandlersLayer.layer(
              McpToolAccess.toLayer(WriteProbeToolkit, {
                write_target: McpToolAccess.writesThreads(
                  (input) => [input.threadId],
                  () => Effect.succeed("ok"),
                ),
              }),
            );
            const callWriteProbe = (
              scope: McpInvocationContext.McpInvocationScope,
              targetThreadId: ThreadId,
            ) =>
              Effect.gen(function* () {
                const built = yield* WriteProbeToolkit;
                const { result } = yield* built
                  .handle("write_target", { threadId: targetThreadId })
                  .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
                return result;
              }).pipe(
                Effect.provide(writeProbeLayer),
                Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                Effect.provideService(
                  ThreadManagementService.ThreadManagementService,
                  threadManagement,
                ),
              );

            expect(yield* callWriteProbe(umbrellaScope, taskA.childThreadId!)).toBe("ok");
            expect(yield* callWriteProbe(umbrellaScope, unrelatedSubA.threadId)).toMatchObject({
              code: "thread_not_found",
            });
            expect(yield* callWriteProbe(childAScope, umbrella.threadId)).toMatchObject({
              code: "thread_not_found",
            });

            // 7. Target project provider enablement is enforced on targetProjectId (not parent).
            const settingsService = yield* ServerSettings.ServerSettingsService;
            yield* settingsService.updateSettings({
              projectSettingsOverrides: {
                [SUB_B_ID]: { providerInstances: { [instanceId]: { enabled: false } } },
              },
            });
            yield* writeBindings({
              [UMBRELLA_ID]: UMBRELLA_BINDING,
              [SUB_A_ID]: SUB_A_BINDING,
              [SUB_B_ID]: SUB_B_BINDING,
            });
            const disabledTargetErr = yield* mcp
              .delegateTask(umbrellaScope, {
                task: "Should fail because codex is disabled on sub-b",
                target: { projectId: SUB_B_ID },
                clientRequestId: "req-sub-b-disabled",
              })
              .pipe(Effect.flip);
            expect(disabledTargetErr.code).toBe("invalid_request");
            expect(disabledTargetErr.message).toMatch(/disabled/i);
            // 8. Deleted child thread still replays idempotently via immutable thread.created event,
            // while conflicting targetProjectId on that same receipt is rejected even via MCP.
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("cmd:delete-child-a"),
              threadId: taskA.childThreadId!,
            });
            yield* writeBindings({
              [UMBRELLA_ID]: { ...UMBRELLA_BINDING, allowedDelegateProjects: [] },
              [SUB_A_ID]: SUB_A_BINDING,
              [SUB_B_ID]: SUB_B_BINDING,
            });
            const replayedDeleted = yield* mcp.delegateTask(umbrellaScope, {
              task: "Implement feature in sub-a",
              target: { projectId: SUB_A_ID },
              clientRequestId: "req-sub-a-1",
            });
            expect(replayedDeleted.taskId).toBe(taskA.taskId);
            expect(replayedDeleted.childThreadId).toBe(taskA.childThreadId);
            const conflictingDeleted = yield* mcp
              .delegateTask(umbrellaScope, {
                task: "Implement feature in sub-a",
                target: { projectId: SUB_B_ID },
                clientRequestId: "req-sub-a-1",
              })
              .pipe(Effect.flip);
            expect(conflictingDeleted.code).toBe("orchestration_error");
            expect(conflictingDeleted.message).toMatch(/conflicting command receipt/i);

            // Cross-project receipt replayed without targetProjectId is still rejected as conflicting.
            const omitTargetOnCrossProject = yield* orchestrator
              .dispatch({
                type: "delegated_task.request",
                commandId: CommandId.make("command:mcp:mcp:delegate-task:req-sub-a-1"),
                parentThreadId: umbrella.threadId,
                parentRunId: umbrella.runId,
                parentNodeId: umbrella.rootNodeId,
                task: "Implement feature in sub-a",
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.flip);
            expect(String(omitTargetOnCrossProject.cause)).toMatch(/conflicting command receipt/i);

            // 9. Authorized target binding digest is durably persisted on the child thread projection
            // (surviving restarts without exposing mcpEndpoint), and rebinding remoteProject on the
            // same runner/endpoint or rebinding umbrella+target while parent is live is rejected.
            const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
            const childAThread = yield* projectionStore.findThread(taskA.childThreadId!);
            expect(childAThread?.crossProjectDelegated).toBe(true);
            expect(childAThread?.remoteDelegateTargetDigest).toBe(
              delegateTargetDigest(SUB_A_BINDING),
            );
            // A same-project grandchild of cross-project childB inherits remoteDelegateTargetDigest
            // (so rebinding sub-b rejects starting the grandchild too) while clearing crossProjectDelegated.
            const childBRunId = RunId.make("run:child-b:active");
            const childBRootNodeId = NodeId.make("node:child-b:root");
            yield* sink.write({
              commandId: CommandId.make("cmd:activate-child-b"),
              events: [
                {
                  id: EventId.make("ev:node:child-b"),
                  type: "node.updated",
                  threadId: taskB.childThreadId!,
                  runId: childBRunId,
                  nodeId: childBRootNodeId,
                  driver,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: childBRootNodeId,
                    threadId: taskB.childThreadId!,
                    runId: childBRunId,
                    parentNodeId: null,
                    rootNodeId: childBRootNodeId,
                    kind: "root_turn",
                    status: "running",
                    countsForRun: true,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    runtimeRequestId: null,
                    checkpointScopeId: null,
                    startedAt: now,
                    completedAt: null,
                  },
                },
                {
                  id: EventId.make("ev:run:child-b"),
                  type: "run.updated",
                  threadId: taskB.childThreadId!,
                  runId: childBRunId,
                  nodeId: childBRootNodeId,
                  driver,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: childBRunId,
                    threadId: taskB.childThreadId!,
                    ordinal: 2,
                    providerInstanceId: instanceId,
                    modelSelection,
                    providerThreadId: null,
                    userMessageId: MessageId.make("msg:child-b:2"),
                    rootNodeId: childBRootNodeId,
                    activeAttemptId: null,
                    status: "running",
                    requestedAt: now,
                    startedAt: now,
                    completedAt: null,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                },
              ],
            });
            const grandchildRes = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make("cmd:sub-b-same-project-grandchild"),
              parentThreadId: taskB.childThreadId!,
              parentRunId: childBRunId,
              parentNodeId: childBRootNodeId,
              task: "Same-project sub-task inside sub-b",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "agent",
              creationSource: "mcp",
            });
            const grandchildCreated = grandchildRes.storedEvents.find(
              (stored) => stored.event.type === "thread.created",
            )?.event;
            expect(
              grandchildCreated?.type === "thread.created"
                ? grandchildCreated.payload.remoteDelegateTargetDigest
                : undefined,
            ).toBe(delegateTargetDigest(SUB_B_BINDING));
            expect(
              grandchildCreated?.type === "thread.created"
                ? grandchildCreated.payload.crossProjectDelegated
                : undefined,
            ).toBeUndefined();
            // Same-project grandchild carries remoteDelegateTargetDigest (inherited) without
            // crossProjectDelegated, so omitted-targetProjectId receipt replay still succeeds.
            const grandchildReplay = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make("cmd:sub-b-same-project-grandchild"),
              parentThreadId: taskB.childThreadId!,
              parentRunId: childBRunId,
              parentNodeId: childBRootNodeId,
              task: "Same-project sub-task inside sub-b",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "agent",
              creationSource: "mcp",
            });
            expect(grandchildReplay.replayed).toBe(true);
            const sameRunnerReboundSubB: RemoteBinding = {
              ...SUB_B_BINDING,
              remoteProject: "agent:seattle:sub-b-other-checkout",
            };
            expect(() =>
              selectBinding(
                { [UMBRELLA_ID]: UMBRELLA_BINDING, [SUB_B_ID]: sameRunnerReboundSubB },
                SUB_B_ID,
                SUB_B_ID,
                subBCwd,
                false,
                {
                  allowChildWriteHandoff: true,
                  requireRemote: true,
                  expectedDelegateTargetDigest:
                    grandchildCreated?.type === "thread.created"
                      ? grandchildCreated.payload.remoteDelegateTargetDigest
                      : undefined,
                },
              ),
            ).toThrow(/changed since delegation/i);
            const sameRunnerReboundSubA: RemoteBinding = {
              ...SUB_A_BINDING,
              remoteProject: "agent:seattle:sub-a-other-checkout",
            };
            expect(() =>
              selectBinding(
                { [UMBRELLA_ID]: UMBRELLA_BINDING, [SUB_A_ID]: sameRunnerReboundSubA },
                SUB_A_ID,
                UMBRELLA_ID,
                subACwd,
                false,
                {
                  allowCrossProjectDelegate: true,
                  requireRemote: true,
                  expectedDelegateTargetDigest: childAThread?.remoteDelegateTargetDigest,
                },
              ),
            ).toThrow(/changed since delegation/i);

            const reboundUmbrella: RemoteBinding = {
              ...UMBRELLA_BINDING,
              runnerId: "runner-b",
              mcpEndpoint: "http://127.0.0.1:19480/mcp",
              remoteProject: "agent:runner-b:umbrella",
            };
            const reboundSubA: RemoteBinding = {
              ...SUB_A_BINDING,
              runnerId: "runner-b",
              mcpEndpoint: "http://127.0.0.1:19480/mcp",
              remoteProject: "agent:runner-b:sub-a",
            };
            expect(() =>
              selectBinding(
                { [UMBRELLA_ID]: reboundUmbrella, [SUB_A_ID]: reboundSubA },
                SUB_A_ID,
                UMBRELLA_ID,
                subACwd,
                false,
                {
                  allowCrossProjectDelegate: true,
                  requireRemote: true,
                  expectedDelegateTargetDigest: childAThread?.remoteDelegateTargetDigest,
                },
              ),
            ).toThrow(/changed since delegation/i);

            const releaseLiveParent =
              providerSessions.remoteRoutes instanceof RemoteRoutes
                ? providerSessions.remoteRoutes.bind(
                    umbrella.threadId,
                    UMBRELLA_BINDING,
                    {
                      callTool: async () => ({}),
                      close: async () => {},
                    } as never,
                    umbrella.runId,
                    { projectId: UMBRELLA_ID, cwd: umbrellaCwd },
                  )
                : () => {};
            try {
              yield* writeBindings({
                [UMBRELLA_ID]: reboundUmbrella,
                [SUB_A_ID]: reboundSubA,
              });
              const liveRebindMcpErr = yield* mcp
                .delegateTask(umbrellaScope, {
                  task: "Should fail because parent is live on seattle, not runner-b",
                  target: { projectId: SUB_A_ID },
                  clientRequestId: "req-rebound-runner-1",
                })
                .pipe(Effect.flip);
              expect(liveRebindMcpErr.code).toBe("capability_denied");

              const liveRebindOrchErr = yield* orchestrator
                .dispatch({
                  type: "delegated_task.request",
                  commandId: CommandId.make("cmd:live-rebind-blocked"),
                  parentThreadId: umbrella.threadId,
                  parentRunId: umbrella.runId,
                  parentNodeId: umbrella.rootNodeId,
                  targetProjectId: SUB_A_ID,
                  task: "Should fail inside Orchestrator when parent is live on seattle",
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  createdBy: "agent",
                  creationSource: "mcp",
                })
                .pipe(Effect.flip);
              expect(String(liveRebindOrchErr.cause)).toMatch(/allowlisted remote delegation/i);
            } finally {
              releaseLiveParent();
            }

            // 10. Same-project delegated task receipt replays cleanly via MCP even when the parent
            // thread carries remoteWorkspaceBound: true (inherited by the same-project child) and
            // later changes projectId via thread.project.adopt-folder — while an explicit retry
            // naming the parent's new adopted projectId is rejected as conflicting!
            const adoptedProjectId = ProjectId.make("umbrella-adopted");
            projectRows.set(adoptedProjectId, {
              id: adoptedProjectId,
              projectId: adoptedProjectId,
              title: "Adopted Umbrella",
              workspaceRoot: umbrellaCwd,
              deletedAt: null,
            });
            yield* projectStore.apply({
              type: "project.created",
              payload: {
                projectId: adoptedProjectId,
                title: "Adopted Umbrella",
                workspaceRoot: umbrellaCwd,
                defaultModelSelection: null,
                scripts: [],
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            } as never);
            const adoptParent = yield* seedLiveThread("thread:adopt-parent", UMBRELLA_ID);
            const adoptParentThread = yield* projectionStore.findThread(adoptParent.threadId);
            yield* sink.write({
              commandId: CommandId.make("cmd:mark-adopt-parent-remote-bound"),
              events: [
                {
                  id: EventId.make("ev:adopt-parent:remote-bound"),
                  type: "thread.metadata-updated",
                  threadId: adoptParent.threadId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    ...adoptParentThread!,
                    remoteWorkspaceBound: true as const,
                    updatedAt: now,
                  },
                },
              ],
            });
            const adoptScope = makeRemoteScope(adoptParent.threadId);
            const sameProjMcpFirst = yield* mcp.delegateTask(adoptScope, {
              task: "Same-project helper task",
              clientRequestId: "req-same-proj-adopt-1",
            });
            const sameProjChildThread = yield* projectionStore.findThread(
              sameProjMcpFirst.childThreadId!,
            );
            expect(sameProjChildThread?.remoteWorkspaceBound).toBe(true);
            expect(sameProjChildThread?.crossProjectDelegated).toBeUndefined();
            yield* sink.write({
              commandId: CommandId.make("cmd:complete-adopt-parent"),
              events: [
                {
                  id: EventId.make("ev:run:adopt-parent:done"),
                  type: "run.updated",
                  threadId: adoptParent.threadId,
                  runId: adoptParent.runId,
                  nodeId: adoptParent.rootNodeId,
                  driver,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: adoptParent.runId,
                    threadId: adoptParent.threadId,
                    ordinal: 1,
                    providerInstanceId: instanceId,
                    modelSelection,
                    providerThreadId: ProviderThreadId.make("pt:thread:adopt-parent"),
                    userMessageId: MessageId.make("msg:thread:adopt-parent"),
                    rootNodeId: adoptParent.rootNodeId,
                    activeAttemptId: null,
                    status: "completed",
                    requestedAt: now,
                    startedAt: now,
                    completedAt: now,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                },
              ],
            });
            yield* orchestrator.dispatch({
              type: "thread.project.adopt-folder",
              commandId: CommandId.make("cmd:adopt-folder-parent"),
              threadId: adoptParent.threadId,
              projectId: adoptedProjectId,
            });
            // Omitting target.projectId replays the original same-project task cleanly after adopt-folder.
            const sameProjMcpReplay = yield* mcp.delegateTask(adoptScope, {
              task: "Same-project helper task",
              clientRequestId: "req-same-proj-adopt-1",
            });
            expect(sameProjMcpReplay.taskId).toBe(sameProjMcpFirst.taskId);
            expect(sameProjMcpReplay.childThreadId).toBe(sameProjMcpFirst.childThreadId);
            // Explicitly specifying the parent's new adopted projectId on the old receipt is rejected!
            const explicitAdoptedConflict = yield* mcp
              .delegateTask(adoptScope, {
                task: "Same-project helper task",
                target: { projectId: adoptedProjectId },
                clientRequestId: "req-same-proj-adopt-1",
              })
              .pipe(Effect.flip);
            expect(explicitAdoptedConflict.code).toBe("orchestration_error");
            expect(explicitAdoptedConflict.message).toMatch(/conflicting command receipt/i);
          }).pipe(Effect.provide(testLayer));
        }).pipe(
          Effect.ensuring(
            Effect.forEach([umbrellaCwd, subACwd, subBCwd, unlistedCwd], (dir) =>
              fs.chmod(dir, 0o755).pipe(Effect.ignore),
            ),
          ),
          Effect.provide(configLayer),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
