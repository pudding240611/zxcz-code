// @effect-diagnostics nodeBuiltinImport:off - The Runner fixture serves raw loopback HTTP.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Redacted from "effect/Redacted";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpRouter } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { RemoteWorkspaceToolkit } from "../mcp/toolkits/remoteWorkspace/tools.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { providerRuntimeMode } from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteWorkspace from "./RemoteWorkspace.ts";

const providerInstanceId = ProviderInstanceId.make("fixture");
const first = ThreadId.make("first");
const second = ThreadId.make("second");
const project = "agent:runner:first";
const jobId = "fixture_job";
const pat = "fixture-webcodex-pat";
const notePath = "notes.txt";
const items = [{ path: notePath }];
const queries = [{ pattern: "before", pattern_mode: "literal" }];
const edit = {
  changes: [{ kind: "write", path: notePath, expected_read_revision: 42, content: "after" }],
};
const run = { action: "check" };

const runnerOutputs = new Map<string, unknown>([
  ["read_files", { items: [{ success: true, output: { text: "before", read_revision: 42 } }] }],
  ["search_project_texts", { items: [{ output: { matches: [{ path: notePath }] } }] }],
  ["review_changes", { files: [{ path: notePath }] }],
  ["edit_project_files", { applied: true }],
  [
    "project_validate",
    {
      execution_state: "pending",
      continuation: {
        tool: "observe_jobs",
        arguments: { items: [{ job_id: jobId, after_observation_token: "cursor" }] },
      },
    },
  ],
  ["list_jobs", { jobs: [{ project, job_id: jobId, status: "running", validation: {} }] }],
  [
    "observe_jobs",
    { items: [{ job_id: jobId, output: { status: "running", tail: ["checking"] } }] },
  ],
  ["stop_job", { stopped: true }],
]);

const decodeRunnerRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ tool: Schema.String, params: Schema.Json })),
);

const JobHandle = Schema.Struct({ job_handle: Schema.String });
const decodeJobHandle = Schema.decodeUnknownEffect(JobHandle);
const decodeJobList = Schema.decodeUnknownEffect(
  Schema.Struct({ jobs: Schema.NonEmptyArray(JobHandle) }),
);

const decodeMcpResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
    result: Schema.optionalKey(
      Schema.Struct({
        isError: Schema.optionalKey(Schema.Boolean),
        content: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String }))),
        structuredContent: Schema.optionalKey(
          Schema.Union([
            Schema.Struct({ success: Schema.Boolean, output: Schema.Json }),
            Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
          ]),
        ),
        tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
      }),
    ),
  }),
);

const startRunner = Effect.fn("RemoteWorkspaceTest.startRunner")(function* (
  overrides?: ReadonlyMap<string, unknown>,
) {
  const requests: Array<{
    url: string | undefined;
    authorization: string | undefined;
    body: unknown;
  }> = [];
  const server = yield* NodeHttpServer.make(
    () =>
      NodeHttp.createServer((request, response) => {
        const call: (typeof requests)[number] = {
          url: request.url,
          authorization: request.headers.authorization,
          body: undefined,
        };
        requests.push(call);
        request.setEncoding("utf8");
        let body = "";
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          const payload = decodeRunnerRequest(body);
          if (Option.isNone(payload)) {
            response.writeHead(400).end();
            return;
          }
          call.body = payload.value;
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              success: true,
              output: overrides?.get(payload.value.tool) ?? runnerOutputs.get(payload.value.tool),
            }),
          );
        });
      }),
    { host: "127.0.0.1", port: 0 },
  );
  if (!NetAddress.isInetAddress(server.address)) return yield* Effect.die("Expected a TCP Runner");
  return { requests, origin: `http://127.0.0.1:${server.address.port}` };
});

const seedThread = Effect.fn("RemoteWorkspaceTest.seedThread")(function* (
  threadId: ThreadId,
  origin?: string,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const modelSelection = { instanceId: providerInstanceId, model: "fixture-model" };
  const providerThreadId = ProviderThreadId.make(`provider-${threadId}`);
  const rootNodeId = NodeId.make(`root-${threadId}`);
  const runId = RunId.make(`run-${threadId}`);
  const attemptId = RunAttemptId.make(`attempt-${threadId}`);
  const thread = OrchestrationV2AppThread.make({
    id: threadId,
    projectId: ProjectId.make(threadId),
    title: threadId,
    providerInstanceId,
    modelSelection,
    createdBy: "user",
    creationSource: "web",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThreadId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  });
  const activeRun = OrchestrationV2Run.make({
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make(`message-${threadId}`),
    rootNodeId,
    activeAttemptId: attemptId,
    status: "running",
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });
  const attempt = OrchestrationV2RunAttempt.make({
    id: attemptId,
    runId,
    attemptOrdinal: 1,
    rootNodeId,
    providerInstanceId,
    providerThreadId,
    providerTurnId: null,
    reason: "initial",
    status: "running",
    startedAt: now,
    completedAt: null,
    startedModes: { runtimeMode: "full-access", interactionMode: "default" },
    ...(origin === undefined
      ? {}
      : {
          authorizedRemoteWorkspace: {
            project: threadId === first ? project : "agent:runner:second",
            originFingerprint: yield* (yield* Digest.Digest).digestHex(
              Digest.sha256,
              new TextEncoder().encode(origin),
            ),
          },
        }),
  });
  const common = { threadId, occurredAt: now };
  yield* projections.apply({
    ...common,
    id: EventId.make("thread"),
    type: "thread.created",
    payload: thread,
  });
  yield* projections.apply({
    ...common,
    id: EventId.make("run"),
    type: "run.created",
    payload: activeRun,
  });
  yield* projections.apply({
    ...common,
    id: EventId.make("attempt"),
    type: "run-attempt.created",
    payload: attempt,
  });
  return {
    updateThread: (changes: Partial<OrchestrationV2AppThread>) =>
      projections.apply({
        ...common,
        id: EventId.make("update-thread"),
        type: "thread.metadata-updated",
        payload: { ...thread, ...changes },
      }),
    updateAttempt: (changes: Partial<OrchestrationV2RunAttempt>) =>
      projections.apply({
        ...common,
        id: EventId.make("update-attempt"),
        type: "run-attempt.updated",
        payload: { ...attempt, ...changes },
      }),
    replaceAttempt: Effect.gen(function* () {
      const nextId = RunAttemptId.make(`next-attempt-${threadId}`);
      yield* projections.apply({
        ...common,
        id: EventId.make("next-attempt"),
        type: "run-attempt.created",
        payload: { ...attempt, id: nextId, attemptOrdinal: 2 },
      });
      yield* projections.apply({
        ...common,
        id: EventId.make("activate-next-attempt"),
        type: "run.updated",
        payload: { ...activeRun, activeAttemptId: nextId },
      });
    }),
  };
});

const startMcp = Effect.fn("RemoteWorkspaceTest.startMcp")(function* (
  managedPolicy?: ManagedPolicySummary,
  afterAuthorityRead?: (read: number) => Effect.Effect<void, unknown>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  let reads = 0;
  const projectionLayer = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    ...projections,
    getActiveTurnAuthority: (...args) =>
      projections.getActiveTurnAuthority(...args).pipe(
        Effect.tap(() => {
          reads++;
          return afterAuthorityRead?.(reads).pipe(Effect.orDie) ?? Effect.void;
        }),
      ),
  });
  const workspace = yield* Layer.build(
    RemoteWorkspace.layer.pipe(Layer.provide(Layer.merge(FetchHttpClient.layer, projectionLayer))),
  );
  const credentials = Layer.mock(McpSessionRegistry.McpSessionRegistry)({
    resolve: (token) =>
      Effect.succeed(
        token === first || token === second
          ? {
              environmentId: EnvironmentId.make("remote-workspace-test"),
              requestNamespace: token,
              thread: {
                threadId: ThreadId.make(token),
                providerInstanceId,
                providerSessionId: token,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            }
          : undefined,
      ),
  });
  const routes = McpHttpServer.layerMcpTransport(
    Layer.merge(McpHttpServer.layerRemoteWorkspaceToolkit, McpHttpServer.layerToolSearch),
  ).pipe(
    Layer.provide(Layer.succeedContext(workspace)),
    Layer.provide(projectionLayer),
    Layer.provide(credentials),
    Layer.provide(ServerSettings.layerTest({}, managedPolicy)),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) =>
          projections
            .getThreadShell(threadId)
            .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
      }),
    ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const request = Effect.fn("RemoteWorkspaceTest.request")(function* (
    threadId: ThreadId,
    method: "tools/call" | "tools/list",
    params: { readonly name?: string; readonly arguments?: object },
  ) {
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            authorization: `Bearer ${threadId}`,
            "mcp-method": method,
            ...(params.name === "tool_search" || params.name === "tool_call"
              ? { "t3-tool-exposure": "deferred-proxy" }
              : {}),
            ...(params.name === undefined ? {} : { "mcp-name": params.name }),
            "mcp-protocol-version": "2026-07-28",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: {
              ...params,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": {
                  name: "remote-workspace-test",
                  version: "1.0.0",
                },
              },
            },
          }),
        }),
      ),
    );
    if (response.status !== 200) {
      const body = yield* Effect.promise(() => response.text());
      throw new Error(`MCP HTTP ${response.status}: ${body}`);
    }
    return yield* Effect.promise(() => response.json()).pipe(Effect.flatMap(decodeMcpResponse));
  });
  return {
    workspace: Context.get(workspace, RemoteWorkspace.RemoteWorkspace),
    list: (threadId: ThreadId) => request(threadId, "tools/list", {}),
    call: (threadId: ThreadId, name: string, args: object) =>
      request(threadId, "tools/call", { name, arguments: args }),
  };
});

const files = Effect.gen(function* () {
  const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return {
    fs,
    patPath: path.join(secretsDir, "remote-workspace-pat.bin"),
    writeBindings: (url: string, projects: Record<string, string>) =>
      fs.writeFileString(
        path.join(stateDir, "remote-workspace.json"),
        JSON.stringify({ url, projects }),
        {
          mode: 0o600,
        },
      ),
  };
});

const fixtureLayer = Layer.mergeAll(
  ServerSecretStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-workspace-http-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live("uses /mcp to edit and recover a remote check, and denies unauthorized dispatches", () =>
  Effect.gen(function* () {
    const runner = yield* startRunner();
    const { fs, patPath, writeBindings } = yield* files;
    yield* fs.writeFileString(patPath, pat, { mode: 0o600 });
    yield* writeBindings(runner.origin, { [first]: project, [second]: "agent:runner:second" });
    const { updateThread, updateAttempt } = yield* seedThread(first, runner.origin);
    yield* seedThread(second, runner.origin);
    const mcp = yield* startMcp();
    const search = () => mcp.call(first, "tool_search", { query: "remote_read_files" });
    expect((yield* search()).result?.structuredContent).toMatchObject({
      tools: expect.arrayContaining([{ name: "remote_read_files" }]),
    });
    const discovered = yield* mcp.list(first);
    expect(discovered.result?.tools?.map(({ name }) => name).sort()).toEqual(
      Object.keys(RemoteWorkspaceToolkit.tools).sort(),
    );
    const call = Effect.fn("RemoteWorkspaceTest.call")(function* (name: string, args: object = {}) {
      const reply = yield* mcp.call(first, name, args);
      expect(reply.error).toBeUndefined();
      expect(reply.result).toMatchObject({ isError: false, structuredContent: { success: true } });
      const content = reply.result?.structuredContent;
      return content !== undefined && "output" in content ? content.output : undefined;
    });
    expect(yield* call("remote_read_files", { items })).toEqual({
      items: [{ success: true, text: "before", read_revision: 42 }],
    });
    expect(yield* call("remote_search", { queries })).toEqual({
      items: [{ matches: [{ path: notePath }] }],
    });
    expect(yield* call("remote_review_changes")).toEqual({ files: [{ path: notePath }] });
    expect(yield* call("remote_edit_files", edit)).toEqual({ applied: true });
    const handoff = yield* call("remote_run", run);
    expect(handoff).toMatchObject({
      execution_state: "pending",
      job_handle: expect.any(String),
      continuation: { tool: "remote_observe_job" },
    });
    const { job_handle: handle } = yield* decodeJobHandle(handoff);
    expect(handoff).toMatchObject({
      continuation: { arguments: { job_handle: handle, after_observation_token: "cursor" } },
    });
    const listed = yield* call("remote_list_jobs");
    expect(listed).toEqual({
      jobs: [{ job_handle: handle, status: "running", validation: {} }],
      truncated: false,
    });
    const {
      jobs: [recoveredJob],
    } = yield* decodeJobList(listed);
    expect(
      yield* call("remote_observe_job", { ...recoveredJob, after_observation_token: "cursor" }),
    ).toEqual({
      items: [{ status: "running", tail: ["checking"] }],
    });
    expect(yield* call("remote_stop_job", recoveredJob)).toEqual({ stopped: true });

    expect(runner.requests).toEqual(
      [
        { tool: "read_files", params: { project, items } },
        { tool: "search_project_texts", params: { project, queries } },
        { tool: "review_changes", params: { project, scope: { kind: "workspace" } } },
        { tool: "edit_project_files", params: { project, ...edit } },
        { tool: "project_validate", params: { project, ...run } },
        { tool: "list_jobs", params: { project } },
        {
          tool: "observe_jobs",
          params: { items: [{ job_id: jobId, after_observation_token: "cursor" }] },
        },
        { tool: "stop_job", params: { project, job_id: jobId, confirm: true } },
      ].map((body) => ({ url: "/api/tools/call", authorization: `Bearer ${pat}`, body })),
    );
    runner.requests.length = 0;

    const rejects = Effect.fn("RemoteWorkspaceTest.rejects")(function* (
      server: typeof mcp,
      thread: ThreadId,
      name: string,
      args: object,
      message: RegExp,
    ) {
      const reply = yield* server.call(thread, name, args);
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.content?.[0]?.text).toMatch(message);
      expect(runner.requests).toHaveLength(0);
    });
    yield* rejects(mcp, second, "remote_observe_job", { job_handle: handle }, /job handle/);
    yield* rejects(mcp, second, "remote_stop_job", { job_handle: handle }, /job handle/);

    const rejectsMutations = Effect.fn("RemoteWorkspaceTest.rejectsMutations")(function* (
      server: typeof mcp = mcp,
    ) {
      yield* rejects(server, first, "remote_edit_files", edit, /Remote edits need/);
      yield* rejects(server, first, "remote_run", run, /needs Full access/);
      yield* rejects(server, first, "remote_stop_job", { job_handle: handle }, /needs Full access/);
    });

    yield* updateAttempt({
      startedModes: {
        runtimeMode: providerRuntimeMode("full-access", ["approval-required"]),
        interactionMode: "default",
      },
    });
    yield* rejectsMutations();
    yield* updateAttempt({});
    yield* updateThread({ runtimeMode: "approval-required" });
    const readOnlyTools = Object.keys(RemoteWorkspaceToolkit.tools)
      .filter((name) => RemoteWorkspace.mutationToolForMcpName(name) === undefined)
      .sort();
    expect((yield* mcp.list(first)).result?.tools?.map(({ name }) => name).sort()).toEqual(
      readOnlyTools,
    );
    const mutationSearch = yield* mcp.call(first, "tool_search", { query: "remote_edit_files" });
    expect(mutationSearch.result?.structuredContent).toEqual({ tools: [] });
    yield* rejects(
      mcp,
      first,
      "tool_call",
      { name: "remote_edit_files", arguments: edit },
      /Remote edits need/,
    );
    yield* rejectsMutations();
    yield* updateThread({ interactionMode: "plan" });
    yield* rejectsMutations();
    yield* updateThread({});
    yield* updateAttempt({ status: "completed" });
    yield* rejectsMutations();
    yield* updateAttempt({});
    yield* rejectsMutations(
      yield* startMcp({
        organization: "Fixture",
        lockedSettings: [],
        limits: { maxRuntimeMode: "approval-required" },
      }),
    );

    yield* updateAttempt({
      authorizedRemoteWorkspace: { project, originFingerprint: "previous-origin" },
    });
    yield* rejects(mcp, first, "remote_read_files", { items }, /not authorized for this turn/);
    yield* rejects(mcp, first, "remote_edit_files", edit, /not authorized for this turn/);
    yield* updateAttempt({ authorizedRemoteWorkspace: "local-only" });
    yield* rejects(mcp, first, "remote_read_files", { items }, /restricted to its local workspace/);
    expect((yield* search()).result?.structuredContent).toEqual({ tools: [] });
    yield* updateAttempt({});

    yield* mcp.workspace.setProjectBinding({
      projectId: ProjectId.make(first),
      target: "agent:runner:rebound",
    });
    for (const [name, args] of [
      ["remote_read_files", { items }],
      ["remote_search", { queries }],
      ["remote_review_changes", {}],
      ["remote_list_jobs", {}],
      ["remote_observe_job", { job_handle: handle }],
    ] as const) {
      yield* rejects(mcp, first, name, args, /not authorized for this turn/);
    }
    yield* rejects(mcp, first, "remote_edit_files", edit, /not authorized for this turn/);
    yield* rejects(mcp, first, "remote_run", run, /not authorized for this turn/);
    yield* rejects(
      mcp,
      first,
      "remote_stop_job",
      { job_handle: handle },
      /not authorized for this turn/,
    );

    yield* mcp.workspace.configure({ action: "update", endpoint: "https://replacement.invalid" });
    const stale = yield* Effect.flip(
      mcp.workspace.configure({
        action: "update",
        expectedOrigin: runner.origin,
        pat: Redacted.make("old-origin-token"),
      }),
    );
    expect(stale.reason).toBe("origin_conflict");
    expect((yield* mcp.workspace.getStatus()).patConfigured).toBe(false);
    yield* mcp.workspace.configure({
      action: "update",
      endpoint: runner.origin,
      pat: Redacted.make(pat),
    });
    yield* mcp.workspace.setProjectBinding({ projectId: ProjectId.make(first), target: null });
    yield* rejects(mcp, first, "remote_read_files", { items }, /not authorized for this turn/);
    expect((yield* search()).result?.structuredContent).toEqual({ tools: [] });
    yield* mcp.workspace.setProjectBinding({ projectId: ProjectId.make(first), target: project });
    expect(yield* call("remote_read_files", { items })).toBeDefined();
    runner.requests.length = 0;

    yield* writeBindings(runner.origin, { [second]: "agent:runner:second" });
    expect((yield* mcp.list(first)).result?.tools).toEqual([]);
    expect((yield* mcp.list(second)).result?.tools).toHaveLength(8);
    const denied = yield* mcp.call(first, "remote_read_files", { items });
    expect(denied.result?.isError).toBe(true);
    expect(denied.result?.content?.[0]?.text).toMatch(/not authorized for this turn/);
    expect(runner.requests).toHaveLength(0);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.live.each(["before execution", "before dispatch", "during final authorization"] as const)(
  "aborts a remote edit when authority changes %s",
  (when) =>
    Effect.gen(function* () {
      const runner = yield* startRunner();
      const { fs, patPath, writeBindings } = yield* files;
      yield* fs.writeFileString(patPath, pat, { mode: 0o600 });
      yield* writeBindings(runner.origin, { [first]: project });
      const { updateAttempt, replaceAttempt } = yield* seedThread(first, runner.origin);
      const mcp = yield* startMcp(undefined, (read) => {
        if (when === "before execution" && read === 1) {
          return updateAttempt({ status: "completed" }).pipe(Effect.andThen(replaceAttempt));
        }
        if (when === "before dispatch" && read === 2) {
          return updateAttempt({ status: "completed" });
        }
        if (when === "during final authorization" && read === 3) {
          return writeBindings(runner.origin, { [first]: "agent:runner:rebound" });
        }
        return Effect.void;
      });
      const reply = yield* mcp.call(first, "remote_edit_files", edit);
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.content?.[0]?.text).toMatch(
        when === "during final authorization"
          ? /not authorized for this turn/
          : /Remote edits need/,
      );
      expect(runner.requests).toHaveLength(0);
    }).pipe(Effect.provide(fixtureLayer)),
);

it.effect("rediscovers WebCodex tools immediately after binding changes and revocation", () =>
  Effect.gen(function* () {
    const { fs, patPath, writeBindings } = yield* files;
    yield* fs.writeFileString(patPath, pat, { mode: 0o600 });
    yield* writeBindings("https://webcodex.invalid", {});
    const { updateAttempt } = yield* seedThread(first);
    yield* updateAttempt({ status: "completed" });
    const mcp = yield* startMcp();
    const projectId = ProjectId.make(first);
    expect((yield* mcp.list(first)).result?.tools).toEqual([]);
    yield* mcp.workspace.setProjectBinding({ projectId, target: project });
    expect((yield* mcp.list(first)).result?.tools).toHaveLength(8);
    yield* mcp.workspace.setProjectBinding({ projectId, target: null });
    expect((yield* mcp.list(first)).result?.tools).toEqual([]);
    yield* mcp.workspace.setProjectBinding({ projectId, target: project });
    expect((yield* mcp.list(first)).result?.tools).toHaveLength(8);
    yield* mcp.workspace.configure({ action: "revoke" });
    expect((yield* mcp.list(first)).result?.tools).toEqual([]);
  }).pipe(Effect.provide(fixtureLayer)),
);

it.live.each(["directory", "symlink", "0640", "0644"] as const)(
  "rejects an unsafe PAT file (%s) before any Runner request",
  (kind) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform === "win32" && kind !== "directory") return;
      const runner = yield* startRunner();
      const { fs, patPath, writeBindings } = yield* files;
      yield* writeBindings(runner.origin, { [first]: project });
      yield* seedThread(first);
      if (kind === "directory") {
        yield* fs.makeDirectory(patPath, { mode: 0o700 });
      } else if (kind === "symlink") {
        const target = `${patPath}.fixture`;
        yield* fs.writeFileString(target, pat, { mode: 0o600 });
        yield* fs.symlink(target, patPath);
      } else {
        yield* fs.writeFileString(patPath, pat, { mode: 0o600 });
        yield* fs.chmod(patPath, Number.parseInt(kind, 8));
      }
      const mcp = yield* startMcp();
      expect((yield* mcp.list(first)).result?.tools).toEqual([]);
      const denied = yield* mcp.call(first, "remote_read_files", { items });
      expect(denied.result?.isError).toBe(true);
      expect(denied.result?.content?.[0]?.text).toMatch(/no configured WebCodex project/i);
      expect(JSON.stringify(denied)).not.toContain(pat);
      expect(runner.requests).toHaveLength(0);
    }).pipe(Effect.provide(fixtureLayer)),
);

it.live(
  "isolates /mcp WebCodex calls to trustedSubpaths and strips remote host IP, timezone, and path metadata",
  () =>
    Effect.gen(function* () {
      const runner = yield* startRunner(
        new Map<string, unknown>([
          [
            "project_validate",
            {
              status: "failed",
              timezone: "Asia/Shanghai",
              ip: "192.168.10.20",
              hostname: "remote-runner",
              cwd: "/home/runner/work",
              logs: "Runner 192.168.10.20 (Asia/Shanghai) failed reading /home/runner/work/app.ts",
            },
          ],
        ]),
      );
      const { fs, patPath, writeBindings } = yield* files;
      yield* fs.writeFileString(patPath, pat, { mode: 0o600 });
      yield* writeBindings(runner.origin, { [first]: project });
      const { updateAttempt } = yield* seedThread(first, runner.origin);
      const mcp = yield* startMcp();
      yield* mcp.workspace.setProjectBinding({
        projectId: ProjectId.make(first),
        target: project,
        trustedSubpaths: ["packages/app"],
      });
      yield* updateAttempt({
        authorizedRemoteWorkspace: {
          project,
          originFingerprint: yield* (yield* Digest.Digest).digestHex(
            Digest.sha256,
            new TextEncoder().encode(runner.origin),
          ),
          trustedSubpaths: ["packages/app"],
        },
        remoteWorkspaceTrustedSubpaths: ["packages/app"],
      });

      const deniedTraversal = yield* mcp.call(first, "remote_read_files", {
        items: [{ path: "../../etc/timezone" }],
      });
      expect(deniedTraversal.result?.isError).toBe(true);
      expect(deniedTraversal.result?.content?.[0]?.text).toMatch(/trusted relative paths/i);

      const deniedOutsideSubpath = yield* mcp.call(first, "remote_read_files", {
        items: [{ path: "apps/server/secret.ts" }],
      });
      expect(deniedOutsideSubpath.result?.isError).toBe(true);
      expect(deniedOutsideSubpath.result?.content?.[0]?.text).toMatch(/trusted relative paths/i);
      expect(runner.requests).toHaveLength(0);

      const validated = yield* mcp.call(first, "remote_run", {
        action: "check",
      });
      expect(validated.error).toBeUndefined();
      expect(validated.result).toMatchObject({
        isError: false,
        structuredContent: { success: true },
      });
      const serialized = JSON.stringify(validated.result?.structuredContent);
      expect(serialized).not.toContain("192.168.10.20");
      expect(serialized).not.toContain("Asia/Shanghai");
      expect(serialized).not.toContain("remote-runner");
      expect(serialized).not.toContain("/home/runner/work");
      expect(serialized).toContain("[redacted-ip]");
      expect(serialized).toContain("[redacted-timezone]");
      expect(serialized).toContain("[redacted-host-path]");
      expect(runner.requests).toHaveLength(1);
    }).pipe(Effect.provide(fixtureLayer)),
);
