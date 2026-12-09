import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import { HttpRouter } from "effect/http";

import { AssetSigner } from "../assets/AssetSigner.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { GitManager } from "../git/GitManager.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { TaskFolders } from "../workspace/TaskFolders.ts";
import { OptimizationProposals } from "../proposals/OptimizationProposals.ts";
import { RemoteWorkspace } from "../workspace/RemoteWorkspace.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import { RemoteWorkspaceToolkit } from "../mcp/toolkits/remoteWorkspace/tools.ts";
import { PreviewAutomationBroker } from "../mcp/PreviewAutomationBroker.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { Workflows } from "../workflows/Workflows.ts";
import { PreviewBrowser } from "../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../project/ProjectSetupScriptRunner.ts";
import { IssueService } from "../issue/IssueService.ts";
import { PullRequestReviewGuideService } from "../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../secrets/SecretRequests.ts";
import { FeedbackStore } from "../feedback/FeedbackStore.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import { DocumentText } from "./DocumentText.ts";
import { EnvironmentThemeService } from "../environmentTheme.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";
import { MemoryToolkit } from "../mcp/toolkits/memory/tools.ts";
import { PreviewToolkit } from "../mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../mcp/toolkits/previewControls/tools.ts";
import { CrossProjectMemory } from "../memory/CrossProjectMemory.ts";
import { PrivateMemoryThreads } from "../memory/PrivateMemoryThreads.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import budget from "./agentContextBudget.json" with { type: "json" };

// Registration only stores tool definitions, so the handlers' services are never called.
const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AnalyticsService)({}),
  Layer.mock(CrossProjectMemory)({}),
  Layer.mock(PrivateMemoryThreads)({}),
  Layer.mock(ProjectionStoreV2)({}),
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(OptimizationProposals)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(RemoteWorkspace)({
    bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
  }),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  Layer.mock(FeedbackStore)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");
const modelToolsOf = (tools: ReadonlyArray<McpSchema.Tool>) =>
  tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

const claudeSystemAppend = () => {
  const { systemPrompt } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "context-budget",
    resume: false,
    cwd: null,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
  });
  return typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "";
};

const codexAdditionalContext = () =>
  Object.values(
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
      { browser: true, device: true },
    ),
  )
    .map((entry) => entry.value)
    .join("");

const layerAdvertisedTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);

// Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
it.effect("only request_secret and send_to_user ask Claude Code to load them up front", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const alwaysLoad = mcp.tools
      .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
      .map(({ tool }) => [tool.name, tool._meta]);
    expect(alwaysLoad).toEqual([
      ["request_secret", { "anthropic/alwaysLoad": true }],
      ["send_to_user", { "anthropic/alwaysLoad": true }],
    ]);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

// CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
// needs the agent-context-increase label. Lower the values when the text shrinks.
it.effect("agent context matches the committed budget", () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const modelTools = modelToolsOf(mcp.tools.map(({ tool }) => tool));
    const memoryTools = modelTools.filter(({ name }) => Object.hasOwn(MemoryToolkit.tools, name));
    expect(memoryTools).toHaveLength(3);
    expect(utf8Bytes(JSON.stringify(memoryTools)) - 1).toBeLessThanOrEqual(1_200);
    const remoteWorkspaceNames = new Set(Object.keys(RemoteWorkspaceToolkit.tools));
    const measured = {
      claudeSystemAppendBytes: utf8Bytes(claudeSystemAppend()),
      codexAdditionalContextBytes: utf8Bytes(codexAdditionalContext()),
      // The model sees these fields. outputSchema and annotations are protocol metadata.
      mcpToolListJsonBytes: utf8Bytes(
        JSON.stringify(modelTools.filter((tool) => !remoteWorkspaceNames.has(tool.name))),
      ),
      boundWorkspaceMcpToolListJsonBytes: utf8Bytes(JSON.stringify(modelTools)),
    };

    expect(
      measured,
      "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
    ).toEqual(budget);
  }).pipe(Effect.provide(layerAdvertisedTools)),
);

const defaultThread = {
  environmentId: EnvironmentId.make("budget-environment"),
  thread: {
    threadId: ThreadId.make("budget-thread"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "budget-session",
  },
  client: undefined,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues", "preview"]),
  requestNamespace: "budget-session",
  issuedAt: 1,
} satisfies McpThreadInvocationScope;

it.effect("lists tools and measures the payload for each caller's context", () =>
  Effect.gen(function* () {
    const settings = yield* Layer.build(ServerSettingsService.layerTest());
    const routes = McpHttpServer.layerMcpTransport(
      McpHttpServer.layerTools.pipe(Layer.provide(toolHandlerServices)),
    ).pipe(
      Layer.provide(Layer.succeedContext(settings)),
      Layer.provide(
        Layer.succeed(McpHttpServer.McpClientAuthenticator, {
          authenticate: (request) =>
            Effect.succeed({
              ...defaultThread,
              thread: undefined,
              client: {
                sessionId: "external-session",
                label: "External MCP client",
                linked: request.headers.authorization === "Bearer linked",
                access:
                  request.headers.authorization === "Bearer read-only"
                    ? "read-only"
                    : "full-access",
              },
            }),
        }),
      ),
      Layer.provide(
        Layer.mock(McpSessionRegistry)({
          resolve: (token) =>
            Effect.succeed(
              ["thread", "subagent", "without-preview"].includes(token)
                ? {
                    ...defaultThread,
                    thread: { ...defaultThread.thread, subagent: token === "subagent" },
                    capabilities: new Set(
                      [...defaultThread.capabilities].filter(
                        (capability) => capability !== "preview" || token !== "without-preview",
                      ),
                    ),
                  }
                : undefined,
            ),
        }),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const list = (token: string, version: "2026-07-28" | "2025-06-18" = "2026-07-28") =>
      Effect.promise(async () => {
        const clientInfo = { name: "budget-test", version: "1" };
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        };
        const post = (method: string, params: object, session?: string) =>
          handler(
            new Request("http://localhost/mcp", {
              method: "POST",
              headers: {
                ...headers,
                "mcp-method": method,
                "mcp-protocol-version": version,
                ...(session === undefined ? {} : { "mcp-session-id": session }),
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method,
                params,
              }),
            }),
          );
        const metadata = {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": clientInfo,
          },
        };
        let session: string | undefined;
        if (version === "2025-06-18") {
          const initialized = await post("initialize", {
            protocolVersion: version,
            capabilities: {},
            clientInfo,
          });
          await initialized.text();
          session = initialized.headers.get("mcp-session-id") ?? undefined;
          expect(session).toBeDefined();
        }
        const response = await post("tools/list", session === undefined ? metadata : {}, session);
        expect(response.status).toBe(200);
        const { result } = (await response.json()) as { result: McpSchema.ListToolsResult };
        return modelToolsOf(result.tools);
      });

    const thread = yield* list("thread");
    const subagent = yield* list("subagent");
    const withoutPreview = yield* list("without-preview");
    const readOnly = yield* list("read-only");
    const names = (tools: typeof thread) => tools.map((tool) => tool.name);
    const parentTools = [
      "schedule_task",
      "list_scheduled_tasks",
      "delete_scheduled_task",
      "run_scheduled_task_now",
      "t3_project_create",
      "t3_project_update",
      "t3_project_delete",
      "t3_project_clone",
      "t3_theme_set",
      "t3_theme_read",
      "t3_environment_read",
      "t3_environment_preferences_update",
      "t3_thread_watch",
      "t3_thread_unwatch",
      "t3_thread_organize",
      "t3_thread_transfer",
      "t3_thread_configure",
    ];
    expect(names(thread)).toEqual(expect.arrayContaining(parentTools));
    expect(names(subagent).filter((name) => parentTools.includes(name))).toEqual([]);
    const previewTools = [
      ...Object.keys(PreviewToolkit.tools),
      ...Object.keys(PreviewControlsToolkit.tools),
    ];
    expect(names(thread)).toEqual(expect.arrayContaining(previewTools));
    expect(names(withoutPreview).filter((name) => previewTools.includes(name))).toEqual([]);
    const deviceTools = names(thread).filter((name) => name.startsWith("device_"));
    expect(deviceTools).not.toHaveLength(0);
    expect(names(withoutPreview)).toEqual(expect.arrayContaining(deviceTools));
    expect(names(subagent)).toEqual(
      expect.arrayContaining([
        ...previewTools,
        ...deviceTools,
        ...names(thread).filter((name) => name.startsWith("task_")),
        "delegate_task",
        "request_secret",
        "send_to_user",
        "t3_thread_read",
        "t3_thread_send",
        "t3_thread_wait",
        "t3_thread_list",
        "t3_queue",
        "t3_pending_request",
      ]),
    );
    expect(names(thread)).toContain("t3_workflow_stop");
    expect(names(readOnly)).not.toContain("t3_workflow_stop");
    expect(names(thread)).toContain("t3_submit_output");

    const regular = yield* list("external", "2025-06-18");
    yield* ServerSettingsService.use((service) =>
      service.updateSettings({ linkedEnvironmentsEnabled: true }),
    ).pipe(Effect.provideContext(settings));
    for (const linked of [yield* list("linked"), yield* list("linked", "2025-06-18")]) {
      for (const [name, fields] of [
        ["t3_thread_launch", ["delegatedFrom", "workflowRun", "allowPlanFallback"]],
        ["t3_thread_send", ["workflowOwner"]],
      ] as const) {
        const properties = (tools: typeof thread) => {
          const schema = tools.find((tool) => tool.name === name)?.inputSchema;
          expect(schema).toBeDefined();
          return Object.keys(schema?.properties ?? {});
        };
        expect(properties(linked)).toEqual(expect.arrayContaining([...fields]));
        expect(properties(thread).filter((key) => fields.some((field) => field === key))).toEqual(
          [],
        );
        expect(properties(regular)).toEqual(properties(thread));
      }
    }

    const measure = (tools: typeof thread) => ({
      tools: tools.length,
      bytes: utf8Bytes(JSON.stringify(tools)),
    });
    expect({
      thread: measure(thread),
      subagent: measure(subagent),
      withoutPreview: measure(withoutPreview),
    }).toMatchInlineSnapshot(`
      {
        "subagent": {
          "bytes": 44638,
          "tools": 73,
        },
        "thread": {
          "bytes": 59373,
          "tools": 92,
        },
        "withoutPreview": {
          "bytes": 49995,
          "tools": 78,
        },
      }
    `);
  }),
);
