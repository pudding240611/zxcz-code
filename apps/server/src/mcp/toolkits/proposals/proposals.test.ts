import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AuthMcpClientAccess,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import {
  layerCollector,
  otherProjectId,
  projectId,
} from "../../../proposals/OptimizationProposals.testkit.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";

const threadId = ThreadId.make("proposal-thread");
const sessionId = "enrolled-external";
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("test-environment"),
  requestNamespace: "proposals-test",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId,
    providerSessionId: "provider-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
};
const external = (
  access: AuthMcpClientAccess,
  id = sessionId,
): McpInvocationContext.McpInvocationScope => ({
  ...scope,
  thread: undefined,
  client: { access, sessionId: id, label: "Proposal bridge" },
});
const clientInfo = { name: "proposal-test", version: "1" };
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});
const layers = Layer.merge(McpHttpServer.layerProposalsToolkit, McpHttpServer.layerToolSearch).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ ...liveThreadShell(threadId), projectId }),
    }),
  ),
  Layer.provide(
    layerCollector.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3CODE_PROPOSAL_SOURCE_PROJECTS: JSON.stringify({ [sessionId]: [projectId] }),
          }),
        ),
      ),
    ),
  ),
);

const invoke = Effect.fn("test.proposals.invoke")(function* (
  caller: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) {
  const server = yield* McpServer.McpServer;
  return yield* server
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.result,
    );
});

const submit = "submit_optimization_proposal";
const list = "list_optimization_proposals";
const input = {
  title: "Use shared fixtures",
  body: "Reduce repeated setup.",
  externalId: "audit:1",
};

it.effect("resolves the authenticated thread's project and refuses a cross-project override", () =>
  Effect.gen(function* () {
    const denied = yield* invoke(scope, submit, { ...input, projectId: otherProjectId });
    assert.isTrue(denied._tag === "Failure" || denied.success.isError);
    const search = yield* invoke(scope, "tool_search", { query: "optimization proposals" });
    assert(search._tag === "Success");
    const searchable = JSON.stringify(search.success.structuredContent);
    assert.include(searchable, submit);
    assert.include(searchable, list);
    const received = yield* invoke(scope, submit, input);
    assert(received._tag === "Success");
    assert.deepInclude(received.success.structuredContent as object, { outcome: "created" });
    const listed = yield* invoke(scope, list, {});
    assert(listed._tag === "Success");
    const text = JSON.stringify(listed.success.structuredContent);
    assert.include(text, input.title);
    assert.notInclude(text, input.body);
  }).pipe(Effect.provide(layers)),
);

it.effect(
  "limits approved outside clients to enrolled projects and rejects read-only callers",
  () =>
    Effect.gen(function* () {
      const caller = external("approval-required");
      const allowed = yield* invoke(caller, submit, { ...input, projectId });
      assert(allowed._tag === "Success");
      assert.isFalse(allowed.success.isError ?? false);
      const browse = yield* invoke(caller, list, { projectId });
      assert(browse._tag === "Success");
      assert.isFalse(browse.success.isError ?? false);

      for (const [principal, target] of [
        [caller, otherProjectId],
        [external("approval-required", "unenrolled"), projectId],
        [external("read-only"), projectId],
      ] as const) {
        const denied = yield* invoke(principal, submit, { ...input, projectId: target });
        assert.isTrue(denied._tag === "Failure" || denied.success.isError);
        const deniedList = yield* invoke(principal, list, { projectId: target });
        assert.isTrue(deniedList._tag === "Failure" || deniedList.success.isError);
      }
    }).pipe(Effect.provide(layers)),
);
