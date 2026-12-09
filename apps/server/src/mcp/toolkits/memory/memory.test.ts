import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthMemoryReadScope,
  AuthMemoryWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  MemoryId,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Context from "effect/Context";
import * as HttpRouter from "effect/http/HttpRouter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SessionStore from "../../../auth/SessionStore.ts";
import * as CrossProjectMemory from "../../../memory/CrossProjectMemory.ts";
import * as PrivateMemoryThreads from "../../../memory/PrivateMemoryThreads.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as RemoteWorkspace from "../../../workspace/RemoteWorkspace.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

const projectId = ProjectId.make("mcp-memory-project");
const threadId = ThreadId.make("mcp-memory-thread");
const runId = RunId.make("mcp-memory-run");
const attemptId = RunAttemptId.make("mcp-memory-attempt");
const sessionId = AuthSessionId.make("mcp-memory-owner");
const providerInstanceId = ProviderInstanceId.make("codex");
const note = {
  kind: "lesson",
  title: "Compile step",
  content: "Compile with the fixture.",
} as const;
const caller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-memory-test"),
  requestNamespace: "mcp-memory-test",
  issuedAt: 1,
  capabilities: new Set(["orchestration"]),
  thread: { threadId, providerInstanceId, providerSessionId: "current-credential", attemptId },
  client: undefined,
};
const Revoked = Context.Service<Ref.Ref<boolean>>("test/memory/Revoked");
const SendRequest = Context.Service<
  (
    method: "tools/list" | "tools/call",
    params: object,
    scope: McpInvocationContext.McpInvocationScope,
  ) => Effect.Effect<{
    readonly error?: unknown;
    readonly result?: {
      readonly isError?: boolean;
      readonly structuredContent?: unknown;
      readonly tools?: ReadonlyArray<{ readonly name: string }>;
    };
  }>
>("test/memory/SendRequest");

const decodeRpc = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.optionalKey(Schema.Unknown),
      result: Schema.optionalKey(
        Schema.Struct({
          isError: Schema.optionalKey(Schema.Boolean),
          structuredContent: Schema.optionalKey(Schema.Unknown),
          tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
        }),
      ),
    }),
  ),
);

const withFixture = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  mode: "default" | "plan" | "read-only" = "default",
) =>
  Effect.gen(function* () {
    const revoked = yield* Ref.make(false);
    const layerDatabase = SqlitePersistence.layerMemory;
    const ledger = CrossProjectMemory.layer.pipe(
      Layer.provideMerge(layerDatabase),
      Layer.provide(NodeCrypto.layer),
    );
    const shell = { ...liveThreadShell(threadId), projectId };
    const runtime = Layer.mergeAll(
      McpProviderSessions.layer,
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getActiveTurnAuthority: (_threadId, _instance, requested) =>
          Effect.succeed({
            thread: shell as unknown as OrchestrationV2AppThread,
            runId,
            attemptId:
              requested === undefined || requested === attemptId
                ? attemptId
                : RunAttemptId.make("stale"),
            startedModes: {
              runtimeMode: mode === "read-only" ? "approval-required" : "full-access",
              interactionMode: mode === "plan" ? "plan" : "default",
            },
          }),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shell),
      }),
      Layer.mock(RemoteWorkspace.RemoteWorkspace)({
        bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
        isThreadBound: () => Effect.succeed(false),
      }),
      PrivateMemoryThreads.layer.pipe(
        Layer.provide(
          Layer.mock(SessionStore.SessionStore)({
            cookieName: "memory-test",
            legacyCookieName: undefined,
            firstPartyScopes: (id) =>
              Ref.get(revoked).pipe(
                Effect.map((isRevoked) =>
                  isRevoked || id !== sessionId
                    ? []
                    : [AuthMemoryReadScope, AuthMemoryWriteScope, AuthOrchestrationReadScope],
                ),
              ),
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(ledger));
    const fixture = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const bank = yield* CrossProjectMemory.CrossProjectMemory;
      const privateMemory = yield* PrivateMemoryThreads.PrivateMemoryThreads;
      yield* sql`
        INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${projectId}, 'Memory', '/repo', '[]', '', '')
      `;
      yield* bank.setPolicy({
        scope: "environment",
        expectedRevision: 0,
        patch: { agentsEnabled: true },
      });
      yield* bank.setPolicy({
        scope: "project",
        projectId,
        expectedRevision: 0,
        patch: {
          recallMode: "project-only",
          allowAgentWrites: true,
        },
      });
      const at = yield* DateTime.now;
      yield* privateMemory.createFence(threadId, projectId, sessionId, at);
      yield* privateMemory.recordRun({ threadId, runId, sessionId, at });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${threadId}, ${projectId}, 'Memory', 'codex', 'full-access', 'default', '', '',
          '{"interactionMode":"default"}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${runId}, ${threadId}, 1, 'codex', 'running', '', json_object('activeAttemptId', ${attemptId}))
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts
          (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES (${attemptId}, ${threadId}, ${runId}, 1, 'root', 'codex', 'provider-thread', 'running', '{}')
      `;
      const services = yield* Effect.context<
        | McpProviderSessions.McpProviderSessions
        | CrossProjectMemory.CrossProjectMemory
        | PrivateMemoryThreads.PrivateMemoryThreads
        | ProjectionStore.ProjectionStoreV2
        | RemoteWorkspace.RemoteWorkspace
        | ThreadManagement.ThreadManagementService
      >();
      const providerSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* providerSessions.set({
        environmentId: caller.environmentId,
        threadId,
        providerInstanceId,
        providerSessionId: "current-credential",
        endpoint: "",
        authorizationHeader: "",
        browserToolsAvailable: false,
        capabilities: caller.capabilities,
      });
      const credentials = new Map<string, McpInvocationContext.McpInvocationScope>();
      const routes = McpHttpServer.layerMcpTransport(
        Layer.merge(McpHttpServer.layerMemoryToolkit, McpHttpServer.layerToolSearch),
      ).pipe(
        Layer.provide(Layer.succeedContext(services)),
        Layer.provide(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(
                credentials.get(token) as McpInvocationContext.McpThreadInvocationScope | undefined,
              ),
          }),
        ),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const request = Effect.fn("memory.test.request")(function* (
        method: "tools/call" | "tools/list",
        params: object,
        scope: McpInvocationContext.McpInvocationScope,
      ) {
        credentials.set("test-credential", scope);
        const response = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/mcp", {
              method: "POST",
              headers: {
                ...("name" in params && typeof params.name === "string"
                  ? { "mcp-name": params.name }
                  : {}),
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                authorization: "Bearer test-credential",
                "mcp-method": method,
                "mcp-protocol-version": "2026-07-28",
                ...(scope.toolExposure === undefined
                  ? {}
                  : { "t3-tool-exposure": scope.toolExposure }),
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
                    "io.modelcontextprotocol/clientInfo": { name: "memory-test", version: "1" },
                  },
                },
              }),
            }),
          ),
        );
        const body = yield* Effect.promise(() => response.text());
        assert.equal(response.status, 200, body);
        return decodeRpc(
          response.headers.get("content-type")?.startsWith("text/event-stream")
            ? (body
                .split("\n")
                .findLast((line) => line.startsWith("data: "))
                ?.slice(6) ?? body)
            : body,
        );
      });
      return yield* program.pipe(
        Effect.provideService(Revoked, revoked),
        Effect.provideService(SendRequest, request),
      );
    });
    return yield* fixture.pipe(Effect.provide(runtime));
  });

const invoke = Effect.fn("memory.test.invoke")(function* (
  name: string,
  args: object,
  scope: McpInvocationContext.McpInvocationScope = caller,
) {
  const request = yield* SendRequest;
  return yield* request("tools/call", { name, arguments: args }, scope);
});

const found = Schema.decodeUnknownSync(Schema.Struct({ id: MemoryId, revision: Schema.Int }));
const resultFailed = (result: Effect.Success<ReturnType<typeof invoke>>) =>
  result.error !== undefined || result.result === undefined || result.result.isError === true;

it.effect("exposes only eligible direct and deferred tools and rechecks after discovery", () =>
  withFixture(
    Effect.gen(function* () {
      const saved = yield* invoke("memory_save", note);
      assert(saved.result !== undefined && !saved.result.isError);
      const direct = yield* invoke("memory_search", { query: "compile" });
      assert(direct.result !== undefined && !direct.result.isError);
      assert.include(JSON.stringify(direct.result.structuredContent), note.content);
      const request = yield* SendRequest;
      const listed = yield* request("tools/list", {}, caller);
      assert.includeMembers(listed.result?.tools?.map(({ name }) => name) ?? [], [
        "memory_search",
        "memory_save",
        "memory_forget",
      ]);
      const deferred = { ...caller, toolExposure: "deferred" as const };
      const deferredInitial = yield* request("tools/list", {}, deferred);
      assert.notInclude(
        deferredInitial.result?.tools?.map(({ name }) => name) ?? [],
        "memory_search",
      );
      const deferredSearch = yield* invoke("tool_search", { query: "memory_search" }, deferred);
      assert.include(
        JSON.stringify(deferredSearch.result?.structuredContent ?? {}),
        "memory_search",
      );
      const deferredLoaded = yield* request("tools/list", {}, deferred);
      assert.include(deferredLoaded.result?.tools?.map(({ name }) => name) ?? [], "memory_search");

      const proxy = { ...caller, toolExposure: "deferred-proxy" as const };
      const initial = yield* request("tools/list", {}, proxy);
      assert.notInclude(initial.result?.tools?.map(({ name }) => name) ?? [], "memory_search");
      const discovery = yield* invoke("tool_search", { query: "memory_search" }, proxy);
      assert(
        discovery.result !== undefined && !discovery.result.isError,
        JSON.stringify(discovery),
      );
      assert.include(JSON.stringify(discovery.result.structuredContent), "memory_search");
      const proxied = yield* invoke(
        "tool_call",
        { name: "memory_search", arguments: { query: "compile" } },
        proxy,
      );
      assert(proxied.result !== undefined && !proxied.result.isError, JSON.stringify(proxied));
      const revoked = yield* Revoked;
      yield* Ref.set(revoked, true);
      const revokedList = yield* request("tools/list", {}, caller);
      assert.notInclude(revokedList.result?.tools?.map(({ name }) => name) ?? [], "memory_search");
      assert.isTrue(resultFailed(yield* invoke("memory_search", { query: "compile" })));
      assert.isTrue(
        resultFailed(
          yield* invoke(
            "tool_call",
            { name: "memory_search", arguments: { query: "compile" } },
            proxy,
          ),
        ),
      );
    }),
  ),
);

it.effect("denies outside and mislabeled callers and protects owner-edited and pinned notes", () =>
  withFixture(
    Effect.gen(function* () {
      const outsider = {
        ...caller,
        client: {
          access: "read-only" as const,
          sessionId: "outside",
          label: "outside",
          linked: true,
        },
      };
      assert.isTrue(resultFailed(yield* invoke("memory_search", { query: "compile" }, outsider)));
      assert.isTrue(resultFailed(yield* invoke("memory_save", note, outsider)));
      const bank = yield* CrossProjectMemory.CrossProjectMemory;
      for (const pinned of [false, true]) {
        const result = yield* invoke("memory_save", {
          ...note,
          content: `${note.content} ${String(pinned)}`,
        });
        assert(result.result !== undefined && !result.result.isError);
        const saved = found(result.result.structuredContent);
        const changed = yield* bank.update({
          id: saved.id,
          expectedRevision: saved.revision,
          patch: { title: "Owner changed", pinned },
        });
        assert.isTrue(
          resultFailed(
            yield* invoke("memory_forget", { id: changed.id, revision: changed.revision }),
          ),
        );
      }
      const own = yield* invoke("memory_save", note);
      assert(own.result !== undefined && !own.result.isError);
      assert.isFalse(
        resultFailed(yield* invoke("memory_forget", found(own.result.structuredContent))),
      );
    }),
  ),
);

it.effect.each(["plan", "read-only"] as const)(
  "allows search and denies memory writes in %s mode",
  (mode) =>
    withFixture(
      Effect.gen(function* () {
        assert.isFalse(resultFailed(yield* invoke("memory_search", { query: "compile" })));
        assert.isTrue(resultFailed(yield* invoke("memory_save", note)));
      }),
      mode,
    ),
);
