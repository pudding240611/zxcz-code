import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { acpMcpContext } from "./adapter.ts";

describe("acpMcpContext profile MCP projection", () => {
  const selfInvocation = {
    command: process.execPath,
    entrypoint: undefined,
  };
  const session = {
    environmentId: EnvironmentId.make("env-acp-profile"),
    threadId: ThreadId.make("thread-acp-profile"),
    providerSessionId: "mcp-session-acp-profile",
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer acp-token",
    browserToolsAvailable: false,
  };
  const profileServers = [
    { slug: "local-docs", name: "Local Docs", url: "http://127.0.0.1:4100/mcp" },
    { slug: "workspace", name: "Collision 1", url: "http://127.0.0.1:4101/mcp" },
    { slug: "t3-code", name: "Collision 2", url: "http://127.0.0.1:4102/mcp" },
    { slug: "t3-code-direct", name: "Collision 3", url: "http://127.0.0.1:4103/mcp" },
    { slug: "workspace-session", name: "Collision 4", url: "http://127.0.0.1:4104/mcp" },
  ];

  it("appends non-reserved profile HTTP MCP servers when mcpOverHttp is enabled locally", () => {
    const context = acpMcpContext(
      session,
      selfInvocation,
      true,
      undefined,
      undefined,
      false,
      profileServers,
    );
    assert.deepEqual(
      context.httpServers.map((server) => server.name),
      ["workspace", "local-docs"],
    );
    assert.deepEqual(context.httpServers[1], {
      type: "http",
      name: "local-docs",
      url: "http://127.0.0.1:4100/mcp",
      headers: [],
    });
  });

  it("stays fail-closed on remote workspaces and when mcpOverHttp is disabled", () => {
    const remoteContext = acpMcpContext(
      session,
      selfInvocation,
      true,
      undefined,
      undefined,
      true,
      profileServers,
    );
    assert.deepEqual(
      remoteContext.httpServers.map((server) => server.name),
      ["workspace"],
    );

    const stdioOnlyContext = acpMcpContext(
      session,
      selfInvocation,
      false,
      undefined,
      undefined,
      false,
      profileServers,
    );
    assert.deepEqual(stdioOnlyContext.httpServers, []);
  });
});
