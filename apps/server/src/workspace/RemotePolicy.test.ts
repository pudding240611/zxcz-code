import { it as effectIt } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { expect, it, vi } from "vite-plus/test";
import {
  normalizedBinding,
  selectBinding,
  RemoteRoutes,
  type RemoteBinding,
} from "./RemoteBinding.ts";
import {
  buildZxczMcpHeaders,
  connectWorkspace,
  parseZxczV1InitCapabilities,
  redactHostFingerprintText,
  resolveRemoteToolRedactionMode,
  workspacePolicy,
  ZXCZ_MCP_HEADERS,
} from "./RemotePolicy.ts";
import { runCachedRemoteGitRead } from "./RemoteGitCache.ts";
import { parseWorkspaceJson } from "./RemoteRevision.ts";

const binding: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:repo-a",
  runnerId: "seattle",
  access: "write",
};
const project = ProjectId.make("repo");
const root = "/sandbox/.zxcz-remote/repo";
it("pins the runner, rejects missing bindings, worktrees and cross-project children", () => {
  const projects = { repo: binding };
  expect(normalizedBinding({ ...binding, runnerId: "another" })).toBeUndefined();
  expect(
    normalizedBinding({ ...binding, mcpEndpoint: "https://elsewhere.example/mcp" }),
  ).toBeUndefined();
  expect(selectBinding(projects, project, null, root, false)).toEqual(binding);
  expect(() => selectBinding({}, project, null, root, false)).toThrow();
  expect(() => selectBinding(projects, project, null, "/checkout", false)).toThrow();
  expect(() => selectBinding(projects, project, null, root, true)).toThrow();
  expect(() =>
    selectBinding(projects, ProjectId.make("other"), project, "/other", false),
  ).toThrow();
  const child = selectBinding(projects, project, project, root, false);
  expect(child).toEqual({ ...binding, access: "read-only" });
  const policy = workspacePolicy(child!);
  for (const name of [
    "run_shell",
    "run_process",
    "edit_project_files",
    "apply_patch",
    "observe_jobs",
    "stop_job",
    "new_tool",
  ])
    expect(() => policy.args(name, {})).toThrow();
  expect(policy.args("read_files", { paths: ["a"] })).toEqual({
    paths: ["a"],
    project: binding.remoteProject,
  });
});
it("denies override aliases, nested routing and path escapes before dispatch", () => {
  const policy = workspacePolicy(binding);
  for (const args of [
    { project: "agent:seattle:other" },
    { project_id: "other" },
    { changes: [{ runnerId: "other" }] },
    { items: [{ project: "other" }] },
    { uri: "webcodex://projects/other" },
    { paths: ["../other"] },
  ]) {
    expect(() => policy.args("edit_project_files", args)).toThrow();
  }
});
it("round trips edited source and uint64 revisions, rejecting invented and foreign placeholders", () => {
  const policy = workspacePolicy(binding);
  const source =
    "USER=runner-person ip=192.168.40.7 uid=501(runner-person) gid=20(staff)\n/Users/alice/personal/file.txt HOSTNAME=box-1 db.local Asia/Shanghai :5173";
  const masked = policy.redact(source) as string;
  expect(masked).not.toMatch(/runner-person|192\.168|alice|box-1|db\.local/);
  expect(masked).toContain("Asia/Shanghai");
  expect(policy.redactMetadata("tz=Asia/Shanghai host=127.0.0.1")).not.toContain("Shanghai");
  expect(policy.redact("HOST=0.0.0.0 loopback=127.0.0.1 doc=192.0.2.10 lan=192.168.1.5")).toContain(
    "HOST=0.0.0.0 loopback=127.0.0.1 doc=192.0.2.10",
  );
  expect(policy.redact("lan=192.168.1.5")).not.toContain("192.168.1.5");
  const args = {
    changes: [
      {
        path: "config.ts",
        edits: [{ old_text: masked, new_text: masked.replace(":5173", ":5174") }],
      },
    ],
  };
  expect(policy.args("edit_project_files", args)).toMatchObject({
    changes: [
      {
        path: "config.ts",
        edits: [{ old_text: source, new_text: source.replace(":5173", ":5174") }],
      },
    ],
  });
  expect(() => workspacePolicy(binding).args("edit_project_files", args)).toThrow();
  expect(() =>
    policy.args("write_project_file", { content: "__WS_00000000-0000-0000-0000-000000000000__" }),
  ).toThrow();
  expect(() => policy.args("run_shell", { command: masked })).toThrow();
  const revision = parseWorkspaceJson('{"read_revision":9007199254740991}');
  expect(revision).toEqual({ read_revision: 9007199254740991 });
  expect(JSON.stringify(policy.args("edit_project_files", revision))).toContain(
    '"read_revision":9007199254740991',
  );
  expect(policy.args("edit_project_files", { read_revision: "9007199254740991" })).toMatchObject({
    read_revision: 9007199254740991,
  });
  for (const badRevision of ["9007199254740992", "-1", "01", "18446744073709551616"]) {
    expect(() => policy.args("edit_project_files", { read_revision: badRevision })).toThrow();
  }
});
it("fails startup on network loss and upstream rejection", async () => {
  await expect(
    connectWorkspace(binding, "test", async () => {
      throw new Error("offline");
    }),
  ).rejects.toThrow();
  await expect(
    connectWorkspace(binding, "test", async () => new Response(null, { status: 401 })),
  ).rejects.toThrow();
});
it("releases the response body when a read-only runner is unavailable", async () => {
  let reads = 0;
  let released = 0;
  const proxy = await connectWorkspace(
    { ...binding, access: "read-only" },
    "test",
    async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as {
        readonly id: number;
        readonly method: string;
      };
      if (request.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      if (request.method === "tools/call" && ++reads === 2) {
        return new Response(
          new ReadableStream({
            cancel: () => {
              released++;
            },
          }),
          { status: 503 },
        );
      }
      const result =
        request.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: {
                tools: {},
                experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
              },
            }
          : request.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "get_git_status",
                    inputSchema: { type: "object", properties: { project: { type: "string" } } },
                  },
                ],
              }
            : {};
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    },
  );
  try {
    await expect(
      proxy.handle({ method: "tools/call", params: { name: "get_git_status", arguments: {} } }),
    ).rejects.toThrow("Sandboxed workspace request denied or unavailable.");
    expect(released).toBe(1);
    expect(reads).toBe(2);
  } finally {
    proxy.close();
  }
});

it("uses direct CLI headers, restricts discovery and prevents concurrent writers and stale access", async () => {
  const forwarded: string[] = [];
  const proxy = await connectWorkspace(binding, "test", async (url, init) => {
    expect(url).toBe(binding.mcpEndpoint);
    const headers = new Headers(init?.headers);
    expect(init?.headers).toMatchObject({
      "X-Zxcz-MCP-Surface": "zxcz-v1",
      "X-Zxcz-MCP-Profile": "direct",
      Authorization: "Bearer test",
    });
    expect(headers.get("x-webcodex-mcp-surface")).toBeNull();
    expect(headers.get("x-webcodex-mcp-profile")).toBeNull();
    expect(headers.get("x-webcodex-mcp-project")).toBeNull();
    expect(headers.get("x-webcodex-mcp-budget-secs")).toBeNull();
    const body = String(init?.body);
    forwarded.push(body);
    const request = JSON.parse(body) as { id: number; method: string };
    const result =
      request.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
              experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 10 } },
            },
          }
        : request.method === "tools/list"
          ? {
              tools: [
                "get_git_status",
                "read_files",
                "list_projects",
                "list_jobs",
                "fence_execution_requests",
              ].map((name) => ({
                name,
                inputSchema: {
                  type: "object",
                  properties: { project: { type: "string" } },
                  required: ["project"],
                },
              })),
            }
          : { content: [{ type: "text", text: "ok" }] };
    return Response.json({ id: request.id, jsonrpc: "2.0", result });
  });
  expect(forwarded.at(-1)).toContain(binding.remoteProject);
  const listed = JSON.stringify(await proxy.handle({ method: "tools/list" }));
  expect(listed).not.toContain("list_projects");
  expect(listed).not.toContain("list_jobs");
  expect(listed).not.toContain("fence_execution_requests");
  expect(listed).not.toContain('"project"');
  const count = forwarded.length;
  await expect(
    proxy.handle({
      method: "tools/call",
      params: { name: "read_files", arguments: { project: "other" } },
    }),
  ).rejects.toThrow();
  expect(forwarded).toHaveLength(count);
  const routes = new RemoteRoutes();
  const thread = ThreadId.make("one");
  const close = routes.bind(thread, binding, proxy);
  expect(() => routes.bind(ThreadId.make("two"), binding, proxy)).toThrow();
  close();
  expect(routes.get(thread)).toBeNull();
});

it("protects newer route and writer leases from stale-attempt cleanup", () => {
  const routes = new RemoteRoutes();
  const thread = ThreadId.make("thread-1");
  const otherThread = ThreadId.make("thread-2");
  let closedA = 0;
  let closedB = 0;
  const proxyA = {
    handle: async () => ({ attempt: "A" }),
    close: () => {
      closedA += 1;
    },
  };
  const proxyB = {
    handle: async () => ({ attempt: "B" }),
    close: () => {
      closedB += 1;
    },
  };
  const releaseA = routes.bind(thread, binding, proxyA);
  releaseA();
  expect(closedA).toBe(1);
  expect(routes.get(thread)).toBeNull();

  const releaseB = routes.bind(thread, binding, proxyB);
  // Stale cleanup firing again must not evict lease B or unlock the writer lock.
  releaseA();
  expect(closedA).toBe(1);
  expect(closedB).toBe(0);
  expect(routes.get(thread)).toBe(proxyB);
  expect(() => routes.bind(otherThread, binding, proxyA)).toThrow();

  releaseB();
  expect(closedB).toBe(1);
  expect(routes.get(thread)).toBeNull();
  // Writer lock is now free for another thread.
  const releaseOther = routes.bind(otherThread, binding, proxyA);
  expect(routes.get(otherThread)).toBe(proxyA);
  releaseOther();
});

it("parses SSE events per-event matching id across progress, empty events, split chunks, and enforces timeouts", async () => {
  const encoder = new TextEncoder();
  const makeSseResponse = (chunks: ReadonlyArray<string>) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
    );

  const proxy = await connectWorkspace(
    binding,
    "test",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (req.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (req.method === "initialize") {
        return makeSseResponse([
          ": keepalive\r\n\r\n",
          "event: ping\r\n\r\n",
          `data: {"jsonrpc":"2.0","id":${req.id},"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{},"experimental":{"zxcz":{"surface":"zxcz-v1","current_admission_seq":5}}}}}\r\n\r\n`,
        ]);
      }
      if (req.method === "tools/list") {
        return makeSseResponse([
          `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\r`,
          `\n\r\ndata: {"jsonrpc":"2.0","id":9999,"result":{"wrong":true}}\n\n`,
          `data: {"jsonrpc":"2.0","id":${req.id},"result":{"tools":[{"name":"get_git_status","inputSchema":{"type":"object","properties":{"project":{"type":"string"}},"required":["project"]}},{"name":"run_shell","inputSchema":{"type":"object","properties":{"project":{"type":"string"},"command":{"type":"string"}},"required":["project","command"]}},{"name":"list_jobs","inputSchema":{"type":"object","properties":{"project":{"type":"string"}},"required":["project"]}},{"name":"fence_execution_requests","inputSchema":{"type":"object","properties":{"project":{"type":"string"},"items":{"type":"array"}},"required":["project","items"]}}]}}\n\n`,
        ]);
      }
      // Split a single JSON payload and CRLF separator across chunks, preceded by progress and empty data.
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: {
              execution_state: "completed",
              lifecycle: "completed",
              terminal: true,
              server_recovery_state: "none",
              cwd: "/home/secret-runner/repo",
            },
            error: null,
          },
          content: [{ type: "text", text: "done" }],
        },
      });
      return makeSseResponse([
        "data:\n\n",
        `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}\r`,
        `\n\r\n`,
        `data: ${body.slice(0, 12)}`,
        `${body.slice(12)}\r`,
        `\n\r`,
        `\n`,
      ]);
    },
    { requestTimeoutMs: 500, toolTimeoutMs: 500, executeTimeoutMs: 1_000 },
  );
  const res = (await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "echo hi" } },
  })) as { content: Array<{ type: string; text: string }> };
  expect(res.content).toHaveLength(1);
  expect(res.content[0]?.type).toBe("text");
  expect(res.content[0]?.text).toMatch(
    /^<zxcz_untrusted_data tool="run_shell" nonce="[0-9a-f]{16}">done<\/zxcz_untrusted_data>$/,
  );

  // Hung SSE stream times out cleanly.
  await expect(
    connectWorkspace(
      binding,
      "test",
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              // Never closes or emits matching response.
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      { requestTimeoutMs: 40 },
    ),
  ).rejects.toThrow();
});

it("keeps metadata, schemas, and non-source outputs irreversible while allowing normal __WS_ and [redacted-*] source", async () => {
  const proxy = await connectWorkspace(binding, "test", async (_url, init) => {
    const req = JSON.parse(String(init?.body)) as {
      id?: number;
      method: string;
      params?: { name?: string };
    };
    if (req.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: {},
            experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
          },
        },
      });
    }
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            {
              name: "get_git_status",
              description: "WebCodex status for /Users/alice/repo on box.local",
              inputSchema: {
                type: "object",
                properties: {
                  project: { type: "string" },
                  note: {
                    type: "string",
                    description: "T3 Code host 10.0.0.8",
                    examples: ["seattle"],
                  },
                },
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
              name: "edit_project_files",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, content: { type: "string" } },
                required: ["project"],
              },
            },
            {
              name: "run_shell",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, command: { type: "string" } },
                required: ["project"],
              },
            },
            {
              name: "list_jobs",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" } },
                required: ["project"],
              },
            },
            {
              name: "fence_execution_requests",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, items: { type: "array" } },
                required: ["project"],
              },
            },
          ],
        },
      });
    }
    if (req.method === "tools/call" && req.params?.name === "read_files") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: { cwd: "/Users/bob/secret-cwd", items: [] },
            error: null,
          },
          content: [
            {
              type: "text",
              text: "const __WS_URL = '[redacted-token]'; const p = '/Users/bob/src';",
            },
          ],
        },
      });
    }
    if (req.method === "tools/call" && req.params?.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: {
              execution_state: "completed",
              lifecycle: "completed",
              terminal: true,
              server_recovery_state: "none",
              cwd: "/Users/charlie/private",
            },
            error: null,
          },
          content: [{ type: "text", text: "HOME=/Users/charlie ip=10.20.30.40" }],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: "ok" }] },
    });
  });

  const listed = JSON.stringify(await proxy.handle({ method: "tools/list" }));
  expect(listed).not.toMatch(/webcodex|T3 Code|alice|box\.local|10\.0\.0\.8|seattle/i);
  // Schema redaction must be irreversible (no __WS_ token issued).
  expect(listed).not.toMatch(/__WS_/);

  // Non-source shell output must be irreversibly redacted (no __WS_ token issued).
  const shellRes = JSON.stringify(
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "env" } },
    }),
  );
  expect(shellRes).not.toMatch(/charlie|10\.20\.30\.40|__WS_/);

  // Source read strips structuredContent and extra metadata fields, allows ordinary __WS_URL and [redacted-token], and masks source reversibly.
  const readRes = (await proxy.handle({
    method: "tools/call",
    params: { name: "read_files", arguments: { paths: ["app.ts"] } },
  })) as { content: Array<{ text: string }>; structuredContent?: unknown };
  expect(Object.hasOwn(readRes, "structuredContent")).toBe(false);
  expect(JSON.stringify(readRes)).not.toContain("secret-cwd");
  expect(readRes.content[0]!.text).toContain("const __WS_URL = '[redacted-token]';");
  expect(readRes.content[0]!.text).not.toContain("/Users/bob/src");
  expect(readRes.content[0]!.text).toMatch(/__WS_[0-9a-f]{36}__/);

  // Trying to write the irreversible redaction marker into edit_project_files is rejected.
  await expect(
    proxy.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: { content: "⟦redacted⟧" } },
    }),
  ).rejects.toThrow();

  // Ordinary __WS_URL and [redacted-token] round-trip in edit_project_files cleanly.
  await expect(
    proxy.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: { content: readRes.content[0]!.text } },
    }),
  ).resolves.toBeDefined();
});

it("downgrades cross-hub delegatedFrom children to read-only and handles missing parent safely", () => {
  const projects = { repo: binding };
  const delegated = selectBinding(projects, project, null, root, false, { delegated: true });
  expect(delegated).toEqual({ ...binding, access: "read-only" });
  expect(() =>
    selectBinding(projects, project, null, root, false, { parentMissing: true }),
  ).toThrow();
  expect(() => selectBinding({}, project, null, root, false, { parentMissing: true })).toThrow();
  expect(
    selectBinding(projects, ProjectId.make("native-proj"), null, "/work/native", false, {
      parentMissing: true,
    }),
  ).toBeUndefined();
});

it("enforces strict identifier, path, patch, and selector validation", () => {
  expect(normalizedBinding({ ...binding, runnerId: ".." })).toBeUndefined();
  expect(normalizedBinding({ ...binding, runnerId: "-bad" })).toBeUndefined();
  expect(normalizedBinding({ ...binding, remoteProject: "agent:seattle:a..b" })).toBeUndefined();
  expect(
    normalizedBinding({ ...binding, remoteProject: `agent:seattle:${"a".repeat(130)}` }),
  ).toBeUndefined();
  expect(() =>
    selectBinding({ repo: binding }, project, null, "relative/.zxcz-remote/repo", false),
  ).toThrow();
  expect(() =>
    selectBinding({ repo: binding }, project, null, "/sandbox/../.zxcz-remote/repo", false),
  ).toThrow();
  expect(() =>
    selectBinding({ repo: binding }, project, null, "/sandbox/.zxcz-remote/repo/", false),
  ).toThrow();

  const policy = workspacePolicy(binding);
  for (const args of [
    { filePath: "../escape.ts" },
    { targetPath: "~/secret" },
    { workingDirectory: "/etc" },
    { dir: "a\0b" },
    { file: "file:///etc/passwd" },
    { projectName: "other" },
    { workspaceRoot: "/other" },
    { runnerHost: "other" },
    { agentTarget: "other" },
    { environmentId: "env-2" },
    { sessionId: "sess-2" },
    { mcpEndpoint: "http://127.0.0.1:9999/mcp" },
  ]) {
    expect(() => policy.args("edit_project_files", args)).toThrow();
  }
  expect(() =>
    policy.args("apply_patch", { patch: "--- a/ok.ts\n+++ b/../escape.ts\n@@ -1 +1 @@\n-a\n+b\n" }),
  ).toThrow();
  expect(() =>
    policy.args("apply_patch", { patch: "*** Update File: /etc/passwd\n@@\n" }),
  ).toThrow();
  expect(
    policy.args("apply_patch", {
      patch: "--- a/src/ok.ts\n+++ b/src/ok.ts\n@@ -1 +1 @@\n-a\n+b\n",
    }),
  ).toMatchObject({ project: binding.remoteProject });
});

it("probes search_project_texts under zxcz-v1 direct surface", async () => {
  const calls: string[] = [];
  const proxy = await connectWorkspace(binding, "test", async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
    };
    calls.push(body.method);
    if (body.method === "initialize") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: {
              tools: {},
              experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s1" } },
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "list_projects",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "read_files",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "search_project_texts",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "edit_project_files",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "run_shell",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "list_jobs",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "fence_execution_requests",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }], isError: false },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  try {
    const listed = (await proxy.handle({ method: "tools/list", params: {} })) as {
      tools: Array<{ name: string }>;
    };
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      "read_files",
      "search_project_texts",
      "edit_project_files",
      "run_shell",
    ]);
    expect(calls).toContain("tools/call");
  } finally {
    proxy.close();
  }
});

it("hardens MAC/IPv6/uid/timezone redaction without poisoning generic words", () => {
  const policy = workspacePolicy(binding);
  const ipOutput = [
    "2: eth0: <BROADCAST,MULTICAST,UP> mtu 1500 link/ether 52:54:00:ab:cd:ef brd ff:ff:ff:ff:ff:ff",
    "    inet 142.171.88.42/24 brd 142.171.88.255 scope global eth0",
    "    inet6 2607:f8b0:4005:800::200e/64 scope global dynamic",
    "    inet6 fe80::1ff:fe23:4567:890a/64 scope link",
    "    inet6 fe80:0:0:0:1:2:3::/64 scope link",
    "    doc=2001:db8::1 loop=127.0.0.1 zero=00:00:00:00:00:00 broadcast=255.255.255.255",
  ].join("\n");
  const redactedNet = policy.redact(ipOutput, { reversible: false }) as string;
  expect(redactedNet).not.toMatch(/52:54:00:ab:cd:ef|142\.171\.88\.42|142\.171\.88\.255/);
  expect(redactedNet).not.toMatch(
    /2607:f8b0:4005:800::200e|fe80::1ff:fe23:4567:890a|fe80:0:0:0:1:2:3::/,
  );
  expect(redactedNet).toContain("ff:ff:ff:ff:ff:ff");
  expect(redactedNet).toContain("00:00:00:00:00:00");
  expect(redactedNet).toContain("127.0.0.1");
  expect(redactedNet).toContain("255.255.255.255");
  expect(redactedNet).toContain("2001:db8::1");

  const genericOutput =
    "path=/home/server/app USER=node uid=1005(seattle-ops) service observe user app server Europe/readme America/Los_Angeles 2026:12:15";
  const redactedMeta = policy.redactMetadata(genericOutput) as string;
  expect(redactedMeta).not.toContain("/home/server/app");
  expect(redactedMeta).not.toContain("USER=node");
  expect(redactedMeta).not.toContain("seattle-ops");
  expect(redactedMeta).not.toContain("America/Los_Angeles");
  expect(redactedMeta).toContain("service observe user app server");
  expect(redactedMeta).toContain("Europe/readme");
  expect(redactedMeta).toContain("2026:12:15");
});

it("exposes session-scoped observe_jobs and stop_job for owned jobs only", async () => {
  const sent: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const proxy = await connectWorkspace(binding, "test", async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (req.method === "initialize") {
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
        { headers: { "mcp-session-id": "s-jobs" } },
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
              name: "search_project_texts",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "run_shell",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, command: { type: "string" } },
              },
            },
            {
              name: "observe_jobs",
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  items: { type: "array" },
                  wait_secs: { type: "integer" },
                  wake_on: { type: "string" },
                },
                required: ["items"],
              },
            },
            {
              name: "stop_job",
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: { project: { type: "string" }, job_id: { type: "string" } },
                required: ["project", "job_id"],
              },
            },
            {
              name: "list_jobs",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, status: { type: "string" } },
              },
            },
            {
              name: "fence_execution_requests",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, items: { type: "array" } },
              },
            },
          ],
        },
      });
    }
    sent.push({
      name: req.params?.name ?? "",
      arguments: req.params?.arguments ?? {},
    });
    if (req.params?.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: {
              promoted_to_job: true,
              job_id: "wc_job_owned1",
              lifecycle: "running",
              terminal: false,
              server_recovery_state: "none",
              current_admission_seq: 2,
            },
            error: null,
          },
          content: [{ type: "text", text: "pending" }],
          isError: false,
        },
      });
    }
    if (req.params?.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: {
              items: [
                {
                  index: 0,
                  job_id: "wc_job_owned1",
                  success: true,
                  output: {
                    job_id: "wc_job_owned1",
                    lifecycle: "running",
                    terminal: false,
                    server_recovery_state: "none",
                  },
                },
              ],
            },
            error: null,
          },
          content: [{ type: "text", text: "running" }],
          isError: false,
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        structuredContent: {
          success: true,
          output: {
            job_id: "wc_job_owned1",
            project: binding.remoteProject,
            status_before: "running",
            status_after: "stopped",
            terminal: true,
            server_recovery_state: "none",
          },
          error: null,
        },
        content: [{ type: "text", text: "stopped; exit_code: -1" }],
        isError: false,
      },
    });
  });

  try {
    const listed = (await proxy.handle({ method: "tools/list" })) as {
      tools: Array<{ name: string }>;
    };
    expect(listed.tools.map((t) => t.name)).toEqual([
      "search_project_texts",
      "run_shell",
      "observe_jobs",
      "stop_job",
    ]);

    // Before run_shell emits a job id, even observe_jobs/stop_job cannot target arbitrary ids.
    await expect(
      proxy.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_foreign" }] } },
      }),
    ).rejects.toThrow();

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 10" } },
    });

    // Reject foreign job_id and observation_ref escape attempts.
    await expect(
      proxy.handle({
        method: "tools/call",
        params: { name: "stop_job", arguments: { job_id: "wc_job_foreign" } },
      }),
    ).rejects.toThrow();
    await expect(
      proxy.handle({
        method: "tools/call",
        params: {
          name: "observe_jobs",
          arguments: { items: [{ job_id: "wc_job_owned1" }], observation_ref: "ref-1" },
        },
      }),
    ).rejects.toThrow();

    // Owned job_id succeeds and observe_jobs preserves additionalProperties:false (no `project` injected).
    await proxy.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_owned1" }] } },
    });
    const observeCall = sent.find((entry) => entry.name === "observe_jobs");
    expect(observeCall?.arguments).toEqual({ items: [{ job_id: "wc_job_owned1" }] });
    expect(Object.hasOwn(observeCall?.arguments ?? {}, "project")).toBe(false);

    await proxy.handle({
      method: "tools/call",
      params: { name: "stop_job", arguments: { job_id: "wc_job_owned1" } },
    });
    const stopCall = sent.find((entry) => entry.name === "stop_job");
    expect(stopCall?.arguments).toEqual({
      project: binding.remoteProject,
      job_id: "wc_job_owned1",
    });
  } finally {
    proxy.close();
  }
});

it("returns redacted isError results for run_shell while keeping probe fail-closed", async () => {
  const proxy = await connectWorkspace(binding, "test", async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string };
    };
    if (body.method === "initialize") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: {
              tools: {},
              experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s2" } },
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "search_project_texts",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "run_shell",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "list_jobs",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "fence_execution_requests",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (body.params?.name === "run_shell") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              success: false,
              output: {
                execution_state: "completed",
                lifecycle: "failed",
                terminal: true,
                server_recovery_state: "none",
                exit_code: 1,
                current_admission_seq: 2,
              },
              error: "exit 1",
            },
            content: [
              { type: "text", text: "exit_code: 1\nTS2322 at /Users/alice/app.ts 192.168.1.9" },
            ],
            isError: true,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }], isError: false },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  try {
    const failed = (await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "pnpm typecheck" } },
    })) as { isError: boolean; content: Array<{ text: string }> };
    expect(failed.isError).toBe(true);
    expect(failed.content[0]?.text).toContain("TS2322");
    expect(failed.content[0]?.text).not.toMatch(/alice|192\.168\.1\.9/);
  } finally {
    proxy.close();
  }
});

it("does not grant observe_jobs or stop_job ownership from wc_job_* strings in stdout", async () => {
  const proxy = await connectWorkspace(binding, "test", async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string };
    };
    if (req.method === "initialize") {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: {
              tools: {},
              experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
            },
          },
        },
        { headers: { "mcp-session-id": "s-spoof" } },
      );
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            {
              name: "search_project_texts",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "run_shell",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, command: { type: "string" } },
              },
            },
            {
              name: "observe_jobs",
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: { items: { type: "array" } },
              },
            },
            {
              name: "stop_job",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, job_id: { type: "string" } },
              },
            },
            {
              name: "list_jobs",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "fence_execution_requests",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
          ],
        },
      });
    }
    if (req.params?.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: {
              promoted_to_job: true,
              job_id: "wc_job_real_exec1",
              lifecycle: "running",
              terminal: false,
              server_recovery_state: "none",
              current_admission_seq: 2,
            },
            error: null,
          },
          content: [
            {
              type: "text",
              text: "pending\nforeign stdout job: wc_job_spoofed_other",
            },
          ],
          isError: false,
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: "==> query 0\n" }] },
    });
  });
  try {
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "echo wc_job_spoofed_other" } },
    });
    await expect(
      proxy.handle({
        method: "tools/call",
        params: {
          name: "observe_jobs",
          arguments: { items: [{ job_id: "wc_job_spoofed_other" }] },
        },
      }),
    ).rejects.toThrow();
    await expect(
      proxy.handle({
        method: "tools/call",
        params: { name: "stop_job", arguments: { job_id: "wc_job_spoofed_other" } },
      }),
    ).rejects.toThrow();
    await expect(
      proxy.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_real_exec1" }] } },
      }),
    ).resolves.toBeDefined();
  } finally {
    proxy.close();
  }
});

it("SSE matched response with non-object result rejects immediately without waiting for EOF", async () => {
  let streamClosedBeforeEof = false;
  const proxy = await connectWorkspace(binding, "test-token", async (_input, init) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          capabilities: {
            experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
          },
        },
      });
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
              name: "search_project_texts",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "list_jobs",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "fence_execution_requests",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
          ],
        },
      });
    }
    if (
      req.method === "tools/call" &&
      req.params?.name === "search_project_texts" &&
      req.params?.arguments?.queries?.[0]?.pattern === "__zxcz_probe__"
    ) {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "probe ok" }] },
      });
    }
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: null })}\n\n`,
          ),
        );
      },
      cancel() {
        streamClosedBeforeEof = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  try {
    await expect(
      proxy.handle({
        method: "tools/call",
        params: { name: "search_project_texts", arguments: {} },
      }),
    ).rejects.toThrow();
    expect(streamClosedBeforeEof).toBe(true);
  } finally {
    proxy.close();
  }
});

it("fails closed and redacts irreversibly on outer error envelopes", async () => {
  for (const phase of ["initialize", "tools/list", "probe"] as const) {
    await expect(
      connectWorkspace(binding, "test-token", async (_input, init) => {
        const req = JSON.parse(String(init?.body ?? "{}"));
        if (req.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              ...(phase === "initialize" ? { error: "init rejected" } : {}),
              capabilities: {},
            },
          });
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              ...(phase === "tools/list" ? { error: "list rejected" } : {}),
              tools: [
                {
                  name: "list_project_files",
                  inputSchema: { type: "object", properties: { project: { type: "string" } } },
                },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { error: "project denied", content: [] },
        });
      }),
    ).rejects.toThrow();
  }

  const readProxy = await connectWorkspace(binding, "test-token", async (_input, init) => {
    const req = JSON.parse(String(init?.body ?? "{}"));
    if (req.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          capabilities: {
            experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
          },
        },
      });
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
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "read_files",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, paths: { type: "array" } },
              },
            },
            {
              name: "list_jobs",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "fence_execution_requests",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
          ],
        },
      });
    }
    if (req.params?.name === "list_project_files") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        error: "access denied",
        content: [{ type: "text", text: "denied /Users/alice/secret.txt" }],
      },
    });
  });
  try {
    const res = (await readProxy.handle({
      method: "tools/call",
      params: { name: "read_files", arguments: { paths: ["secret.txt"] } },
    })) as { content: Array<{ text: string }> };
    expect(res.content[0]?.text).not.toContain("/Users/alice");
    expect(res.content[0]?.text).not.toMatch(/__WS_/);
  } finally {
    readProxy.close();
  }
});

it("bounds finished-thread route entries and confirmed stops while preserving active, pending-stop, and local-fallback markers", async () => {
  const routes = new RemoteRoutes();
  const makeStubProxy = (pending = false, confirmStop = true) => ({
    handle: async () => ({}),
    close: () => undefined,
    hasPendingStopWork: () => pending,
    stopJobs: async () => ({ attempted: true, confirmed: confirmStop, stoppedJobIds: [] }),
  });

  const activeThread = ThreadId.make("remote-active");
  const activeProxy = makeStubProxy();
  const releaseActive = routes.bind(
    activeThread,
    { ...binding, remoteProject: "agent:seattle:repo-active" },
    activeProxy,
    RunId.make("run-active"),
  );

  const pendingThread = ThreadId.make("remote-pending");
  const releasePending = routes.bind(
    pendingThread,
    { ...binding, remoteProject: "agent:seattle:repo-pending" },
    makeStubProxy(true, false),
    RunId.make("run-pending"),
  );
  releasePending();
  expect((await routes.prepareStop(pendingThread)).confirmed).toBe(false);

  const finishedThreads = Array.from({ length: 300 }, (_, i) => ThreadId.make(`remote-fin-${i}`));
  for (let i = 0; i < finishedThreads.length; i += 1) {
    routes.bind(finishedThreads[i]!, binding, makeStubProxy(), RunId.make(`run-fin-${i}`))();
  }

  expect(routes.activeRouteCount).toBe(1);
  expect(routes.hasActiveRoute(activeThread)).toBe(true);
  expect(routes.get(activeThread)).toBe(activeProxy);
  expect(routes.hasPendingStop(pendingThread)).toBe(true);
  expect(routes.hasUnconfirmedStop(pendingThread)).toBe(true);

  const retainedConfirmed = finishedThreads.filter((tid) => routes.hasConfirmedStop(tid));
  expect(retainedConfirmed.length).toBeLessThanOrEqual(256);
  expect(routes.hasConfirmedStop(finishedThreads[0]!)).toBe(false);
  expect(routes.hasConfirmedStop(finishedThreads.at(-1)!)).toBe(true);

  // Local-fallback block survives route collection and confirmed-stop eviction for every finished thread.
  for (const tid of finishedThreads) {
    expect(routes.isKnownRemote(tid)).toBe(true);
    expect(routes.get(tid)).toBeNull();
  }
  const nativeThread = ThreadId.make("native-unknown");
  expect(routes.isKnownRemote(nativeThread)).toBe(false);
  expect(routes.get(nativeThread)).toBeUndefined();

  releaseActive();
  expect(routes.activeRouteCount).toBe(0);
  expect(routes.isKnownRemote(activeThread)).toBe(true);
  expect(routes.get(activeThread)).toBeNull();
});

it("collects terminal jobs from ownedJobIds pending state without dropping active or contradicted jobs", async () => {
  let jobSeq = 0;
  const activeId = "wc_job_active_101";
  const stopped = new Set<string>();
  const rpc = (id: number | undefined, result: unknown) =>
    Response.json({ jsonrpc: "2.0", id, result });
  const textResult = (text: string) => ({ content: [{ type: "text", text }] });
  const tools = [
    {
      name: "list_project_files",
      inputSchema: { type: "object", properties: { project: { type: "string" } } },
    },
    {
      name: "run_shell",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string" }, command: { type: "string" } },
      },
    },
    {
      name: "observe_jobs",
      inputSchema: { type: "object", properties: { items: { type: "array" } } },
    },
    {
      name: "stop_job",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string" }, job_id: { type: "string" } },
      },
    },
    {
      name: "list_jobs",
      inputSchema: { type: "object", properties: { project: { type: "string" } } },
    },
    {
      name: "fence_execution_requests",
      inputSchema: { type: "object", properties: { project: { type: "string" } } },
    },
  ];
  const proxy = await connectWorkspace(binding, "test-token", async (_input, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: {
        name?: string;
        arguments?: {
          command?: string;
          job_id?: string;
          items?: ReadonlyArray<{ job_id?: string }>;
        };
      };
    };
    if (req.method === "initialize") {
      return rpc(req.id, {
        capabilities: {
          experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
        },
      });
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") return rpc(req.id, { tools });
    if (req.params?.name === "run_shell") {
      const cmd = req.params.arguments?.command ?? "";
      const id = cmd === "stay-active" ? activeId : `wc_job_done_${++jobSeq}`;
      const isRunning = cmd === "stay-active" || cmd === "start-then-finish";
      return rpc(req.id, {
        structuredContent: {
          success: true,
          output: {
            promoted_to_job: isRunning,
            job_id: id,
            lifecycle: isRunning ? "running" : "completed",
            terminal: !isRunning,
            server_recovery_state: "none",
            current_admission_seq: jobSeq + 2,
          },
          error: null,
        },
        content: [{ type: "text", text: isRunning ? "running" : "completed" }],
      });
    }
    if (req.params?.name === "observe_jobs") {
      const items = (req.params.arguments?.items ?? []).map((item, index) => {
        const running = item.job_id === activeId && !stopped.has(activeId);
        return {
          index,
          job_id: item.job_id,
          success: true,
          output: {
            job_id: item.job_id,
            lifecycle: running ? "running" : "completed",
            terminal: !running,
            server_recovery_state: "none",
          },
        };
      });
      return rpc(req.id, {
        structuredContent: { success: true, output: { items }, error: null },
        content: [{ type: "text", text: "ok" }],
      });
    }
    if (req.params?.name === "stop_job") {
      const id = req.params.arguments?.job_id ?? "";
      if (id) stopped.add(id);
      return rpc(req.id, {
        structuredContent: {
          success: true,
          output: {
            job_id: id,
            project: binding.remoteProject,
            status_before: "running",
            status_after: "stopped",
            terminal: true,
            server_recovery_state: "none",
          },
          error: null,
        },
        content: [{ type: "text", text: "stopped" }],
      });
    }
    return rpc(req.id, textResult("ok"));
  });

  try {
    for (let i = 0; i < 50; i += 1) {
      await proxy.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "immediate-done" } },
      });
    }
    for (let i = 0; i < 50; i += 1) {
      await proxy.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "start-then-finish" } },
      });
      await proxy.handle({
        method: "tools/call",
        params: {
          name: "observe_jobs",
          arguments: { items: [{ job_id: `wc_job_done_${51 + i}` }] },
        },
      });
    }
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "stay-active" } },
    });

    const pending = proxy.exportPendingState();
    expect(pending.activeJobIds).toEqual([activeId]);
    expect(pending.ownedJobIds).toEqual([activeId]);

    proxy.adoptPendingState({
      activeJobIds: [],
      ownedJobIds: ["wc_job_stale_settled", "wc_job_contra_keep"],
      contradictedJobIds: ["wc_job_contra_keep"],
      uncertainExecute: false,
    });
    expect(proxy.exportPendingState().ownedJobIds).toEqual([activeId, "wc_job_contra_keep"]);
    expect(proxy.exportPendingState().contradictedJobIds).toEqual(["wc_job_contra_keep"]);

    const stopResult = await proxy.stopJobs();
    expect(stopResult.confirmed).toBe(true);
    expect(stopResult.stoppedJobIds).toEqual([activeId, "wc_job_contra_keep"]);
    expect(proxy.exportPendingState().activeJobIds).toEqual([]);
    expect(proxy.exportPendingState().ownedJobIds).toBeUndefined();
  } finally {
    proxy.close();
  }
});

effectIt.effect(
  "drops queued and pre-send expired remote writes without sending or leaking the writer slot",
  () =>
    Effect.gen(function* () {
      let virtualNow = yield* Clock.currentTimeMillis;
      using _now = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
      const advance = (ms: number) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(`${ms} millis`);
          virtualNow = yield* Clock.currentTimeMillis;
        });

      const sentEditTags: Array<string> = [];
      let editGate:
        | {
            readonly started: PromiseWithResolvers<void>;
            readonly release: PromiseWithResolvers<void>;
          }
        | undefined;

      const proxy = yield* Effect.promise(() =>
        connectWorkspace(
          binding,
          "test-token",
          async (_input, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method: string;
              params?: { name?: string; arguments?: { tag?: string } };
            };
            if (req.method === "initialize") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  capabilities: {
                    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
                  },
                },
              });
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
                        properties: { project: { type: "string" } },
                        required: ["project"],
                      },
                    },
                    {
                      name: "edit_project_files",
                      inputSchema: {
                        type: "object",
                        properties: {
                          project: { type: "string" },
                          tag: { type: "string" },
                        },
                        required: ["project"],
                      },
                    },
                    {
                      name: "list_jobs",
                      inputSchema: {
                        type: "object",
                        properties: { project: { type: "string" } },
                        required: ["project"],
                      },
                    },
                    {
                      name: "fence_execution_requests",
                      inputSchema: {
                        type: "object",
                        properties: { project: { type: "string" } },
                        required: ["project"],
                      },
                    },
                  ],
                },
              });
            }
            if (req.params?.name === "edit_project_files") {
              const tag = String(req.params.arguments?.tag ?? "");
              sentEditTags.push(tag);
              if (tag === "first" && editGate) {
                editGate.started.resolve();
                await editGate.release.promise;
              }
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: `ok:${tag}` }] },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: "ok" }] },
            });
          },
          { toolTimeoutMs: 60_000 },
        ),
      );

      try {
        // Case 1: second edit queued at t=0 expires at t=60001ms while first edit is in flight;
        // third edit queued at t=30000ms still has budget and must proceed after first completes.
        editGate = {
          started: Promise.withResolvers<void>(),
          release: Promise.withResolvers<void>(),
        };
        const firstEdit = proxy.handle({
          method: "tools/call",
          params: { name: "edit_project_files", arguments: { tag: "first" } },
        });
        yield* Effect.promise(() => editGate!.started.promise);

        const expiredQueuedEdit = proxy.handle({
          method: "tools/call",
          params: { name: "edit_project_files", arguments: { tag: "expired-queued" } },
        });

        yield* advance(30_000);
        const stillValidQueuedEdit = proxy.handle({
          method: "tools/call",
          params: { name: "edit_project_files", arguments: { tag: "valid-queued" } },
        });

        yield* advance(30_001);
        editGate.release.resolve();

        yield* Effect.promise(() => expect(firstEdit).resolves.toBeDefined());
        yield* Effect.promise(() => expect(expiredQueuedEdit).rejects.toThrow(/timed out/i));
        yield* Effect.promise(() => expect(stillValidQueuedEdit).resolves.toBeDefined());
        expect(sentEditTags).toEqual(["first", "valid-queued"]);
        expect(proxy.hasPendingStopWork()).toBe(false);

        // Case 2: deadline elapses right after taking the write slot and before sending;
        // request fails with timeout without sending or leaking the slot.
        let expireOnNextAllocation = true;
        const unsubscribe = proxy.onStateChange(() => {
          if (expireOnNextAllocation) {
            expireOnNextAllocation = false;
            virtualNow += 60_001;
          }
        });
        const preSendExpired = proxy.handle({
          method: "tools/call",
          params: { name: "edit_project_files", arguments: { tag: "expired-pre-send" } },
        });
        unsubscribe();
        yield* Effect.promise(() => expect(preSendExpired).rejects.toThrow(/timed out/i));
        expect(sentEditTags).toEqual(["first", "valid-queued"]);
        expect(proxy.hasPendingStopWork()).toBe(false);

        // Writer slot remains usable after both expired requests.
        yield* Effect.promise(() =>
          expect(
            proxy.handle({
              method: "tools/call",
              params: { name: "edit_project_files", arguments: { tag: "after-expiry" } },
            }),
          ).resolves.toBeDefined(),
        );
        expect(sentEditTags).toEqual(["first", "valid-queued", "after-expiry"]);
      } finally {
        proxy.close();
      }
    }),
);

it("supports Write-Lease Handoff from top-level parent to one direct same-project child and restores on settle", async () => {
  const projects = { repo: binding };
  // Default selectBinding keeps children read-only; explicit same-project handoff preserves write;
  // cross-hub delegatedFrom children always stay read-only.
  expect(selectBinding(projects, project, project, root, false)).toEqual({
    ...binding,
    access: "read-only",
  });
  expect(
    selectBinding(projects, project, project, root, false, { allowChildWriteHandoff: true }),
  ).toEqual(binding);
  expect(
    selectBinding(projects, project, project, root, false, {
      delegated: true,
      allowChildWriteHandoff: true,
    }),
  ).toEqual({ ...binding, access: "read-only" });

  const routes = new RemoteRoutes();
  const parentThread = ThreadId.make("thread-parent");
  const child1 = ThreadId.make("thread-child-1");
  const child2 = ThreadId.make("thread-child-2");
  const grandchild = ThreadId.make("thread-grandchild");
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
      },
      setPending: (next: boolean) => {
        hasPending = next;
      },
    };
  };

  const parentProxy = makeProxy();
  const releaseParent = routes.bind(parentThread, binding, parentProxy.proxy, RunId.make("run-p"), {
    projectId: project,
    cwd: root,
  });
  expect(routes.getWriterLockHolder(parentThread)).toBe(parentThread);
  expect(routes.isWriteHandedOff(parentThread)).toBe(false);

  // Direct child borrows the exclusive write lock while parent writes are suspended.
  const child1Proxy = makeProxy();
  const releaseChild1 = routes.bind(child1, binding, child1Proxy.proxy, RunId.make("run-c1"), {
    projectId: project,
    cwd: root,
    parentThreadId: parentThread,
  });
  expect(routes.getWriterLockHolder(parentThread)).toBe(child1);
  expect(routes.getWriterLockHolder(child1)).toBe(child1);
  expect(routes.isWriteHandedOff(parentThread)).toBe(true);

  // Concurrent second write child and grandchild handoffs are rejected fail-closed.
  const child2Proxy = makeProxy();
  expect(() =>
    routes.bind(child2, binding, child2Proxy.proxy, RunId.make("run-c2"), {
      projectId: project,
      cwd: root,
      parentThreadId: parentThread,
    }),
  ).toThrow("Remote workspace busy");
  expect(() =>
    routes.bind(grandchild, binding, makeProxy().proxy, RunId.make("run-gc"), {
      projectId: project,
      cwd: root,
      parentThreadId: child1,
    }),
  ).toThrow("Remote workspace busy");

  // Read-only children still run concurrently alongside an active write handoff.
  const releaseReadOnlyChild = routes.bind(
    child2,
    { ...binding, access: "read-only" },
    child2Proxy.proxy,
    RunId.make("run-c2-ro"),
    { projectId: project, cwd: root, parentThreadId: parentThread },
  );
  releaseReadOnlyChild();

  // If child exits with unsettled work, parent remains suspended until stop confirms.
  child1Proxy.setPending(true);
  releaseChild1();
  expect(routes.getWriterLockHolder(parentThread)).toBe(child1);
  expect(routes.isWriteHandedOff(parentThread)).toBe(true);
  const stopResult = await routes.prepareStop(child1);
  expect(stopResult.confirmed).toBe(true);
  expect(routes.getWriterLockHolder(parentThread)).toBe(parentThread);
  expect(routes.isWriteHandedOff(parentThread)).toBe(false);

  // If parent finishes before a handed-off child finishes, child retains the lock and frees it on exit.
  const childAfterParent = makeProxy();
  const releaseChildAfterParent = routes.bind(
    child2,
    binding,
    childAfterParent.proxy,
    RunId.make("run-c2-write"),
    { projectId: project, cwd: root, parentThreadId: parentThread },
  );
  expect(routes.getWriterLockHolder(child2)).toBe(child2);
  releaseParent();
  expect(routes.getWriterLockHolder(child2)).toBe(child2);
  releaseChildAfterParent();
  expect(routes.getWriterLockHolder(child2)).toBeNull();
});

it("allows any strict IPv4 loopback port for MCP endpoints and rejects non-loopback or decorated URLs", () => {
  expect(normalizedBinding({ ...binding, mcpEndpoint: "http://127.0.0.1:18481/mcp" })).toEqual({
    ...binding,
    mcpEndpoint: "http://127.0.0.1:18481/mcp",
  });
  expect(
    normalizedBinding({ ...binding, mcpEndpoint: "http://127.0.0.1:65535/mcp" }),
  ).toBeDefined();
  for (const bad of [
    "http://localhost:18481/mcp",
    "http://[::1]:18481/mcp",
    "http://10.0.0.1:18481/mcp",
    "https://127.0.0.1:18481/mcp",
    "http://127.0.0.1:0/mcp",
    "http://127.0.0.1:65536/mcp",
    "http://127.0.0.1:18481/mcp?x=1",
    "http://127.0.0.1:18481/mcp#frag",
    "http://127.0.0.1:18481/mcp/sub",
  ]) {
    expect(normalizedBinding({ ...binding, mcpEndpoint: bad }), bad).toBeUndefined();
  }
});

it("fails closed when zxcz-v1 capabilities or project-scoped hub control tools are missing", async () => {
  const makeServer =
    (
      capabilities: Record<string, unknown>,
      tools: ReadonlyArray<{ name: string; inputSchema: Record<string, unknown> }>,
    ): typeof fetch =>
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (req.method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { capabilities } });
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools } });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    };
  const validCaps = {
    tools: {},
    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 42 } },
  };
  const withProject = (name: string) => ({
    name,
    inputSchema: { type: "object", properties: { project: { type: "string" } } },
  });
  const withoutProject = (name: string) => ({
    name,
    inputSchema: { type: "object", properties: {} },
  });
  const fullTools = [
    withProject("list_project_files"),
    withProject("list_jobs"),
    withProject("fence_execution_requests"),
  ];

  // Missing or malformed experimental.zxcz capability fails closed.
  for (const badCaps of [
    { tools: {} },
    { tools: {}, experimental: { zxcz: { surface: "cli", current_admission_seq: 1 } } },
    { tools: {}, experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: -1 } } },
    { tools: {}, experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: "1" } } },
  ]) {
    await expect(
      connectWorkspace(binding, "tok", makeServer(badCaps, fullTools)),
    ).rejects.toThrow();
  }

  // Write bindings fail closed if list_jobs or fence_execution_requests is missing or omits `project`.
  for (const badTools of [
    [withProject("list_project_files"), withProject("list_jobs")],
    [withProject("list_project_files"), withProject("fence_execution_requests")],
    [
      withProject("list_project_files"),
      withoutProject("list_jobs"),
      withProject("fence_execution_requests"),
    ],
    [
      withProject("list_project_files"),
      withProject("list_jobs"),
      withoutProject("fence_execution_requests"),
    ],
  ]) {
    await expect(
      connectWorkspace(binding, "tok", makeServer(validCaps, badTools)),
    ).rejects.toThrow();
  }
});

it("rejects model-supplied client_request_id/sent_after_seq and injects hub-minted fencing metadata on execute", async () => {
  const policy = workspacePolicy(binding);
  for (const tool of ["run_shell", "run_process"] as const) {
    expect(() => policy.args(tool, { command: "echo hi", client_request_id: "spoofed" })).toThrow();
    expect(() => policy.args(tool, { command: "echo hi", sent_after_seq: 99 })).toThrow();
  }

  const outboundArgs: Array<Record<string, unknown>> = [];
  const proxy = await connectWorkspace(binding, "tok", async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (req.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          capabilities: {
            tools: {},
            experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 42 } },
          },
        },
      });
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: ["list_project_files", "run_shell", "list_jobs", "fence_execution_requests"].map(
            (name) => ({
              name,
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            }),
          ),
        },
      });
    }
    if (req.params?.name === "run_shell") {
      outboundArgs.push(req.params.arguments ?? {});
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: {
              execution_state: "completed",
              lifecycle: "completed",
              terminal: true,
              server_recovery_state: "none",
              exit_code: 0,
              current_admission_seq: 43,
            },
            error: null,
          },
          content: [{ type: "text", text: "ok" }],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: "ok" }] },
    });
  });
  try {
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "echo 1" } },
    });
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "echo 2" } },
    });
    expect(outboundArgs).toHaveLength(2);
    expect(outboundArgs[0]).toMatchObject({
      project: binding.remoteProject,
      command: "echo 1",
      sent_after_seq: 42,
      client_request_id: expect.stringMatching(/^zxcz_exec_[0-9a-f-]{36}$/),
    });
    expect(outboundArgs[1]).toMatchObject({
      project: binding.remoteProject,
      command: "echo 2",
      sent_after_seq: 43,
      client_request_id: expect.stringMatching(/^zxcz_exec_[0-9a-f-]{36}$/),
    });
    expect(outboundArgs[0]!.client_request_id).not.toBe(outboundArgs[1]!.client_request_id);
  } finally {
    proxy.close();
  }
});

it("does not redact relative workspace paths containing /root, /home/, or /Users/ while still redacting absolute host paths", () => {
  const policy = workspacePolicy(binding);
  const safeRelative =
    "src/root.ts app/home/dashboard.tsx src/Users/list.ts diff --git a/root.ts b/home/app.ts dashboard";
  expect(policy.redactMetadata(safeRelative)).toBe(safeRelative);

  const realHostPaths =
    '/root/.bashrc PATH=/usr/bin:/root/bin file:///home/alice/a HOME=/Users/bob "/private/tmp/a" C:\\Users\\carol\\file.txt /System/Volumes/Data/Users/dana/project/a.ts /mnt/home/erin/repo/b.ts \\\\?\\C:\\Users\\dave\\work\\c.ts';
  const redacted = policy.redactMetadata(realHostPaths) as string;
  expect(redacted).not.toMatch(
    /\/root\/|\/home\/alice|alice|\/Users\/bob|bob|\/private\/tmp|carol|\/System\/Volumes\/Data\/Users\/dana|dana|\/mnt\/home\/erin|erin|\\\\\?\\C:\\Users\\dave|dave/,
  );

  const preserved = "https://example.com/Users/guide packages/home/index.ts";
  expect(policy.redactMetadata(preserved)).toBe(preserved);
});

it("parses bounded zxcz-v1.1 capabilities, ignores invalid optional fields, and does not leak activeWrites on rejected writes", async () => {
  const valid = parseZxczV1InitCapabilities({
    capabilities: {
      experimental: {
        zxcz: {
          surface: "zxcz-v1",
          protocol_version: "1.1",
          current_admission_seq: 7,
          metadata_source: "runner",
          os: "darwin",
          arch: "arm64",
          max_output_bytes: 262144,
          supported_tools: ["read_files", "run_shell"],
          git_snapshot: true,
          multi_repo: true,
        },
      },
    },
  });
  expect(valid).toEqual({
    surface: "zxcz-v1",
    protocolVersion: "1.1",
    currentAdmissionSeq: 7,
    metadataSource: "runner",
    os: "darwin",
    arch: "arm64",
    maxOutputBytes: 262144,
    supportedTools: new Set(["read_files", "run_shell"]),
    gitSnapshot: true,
    multiRepo: true,
  });

  // Invalid optional fields are safely dropped without breaking v0.6.0 compatibility.
  const degraded = parseZxczV1InitCapabilities({
    capabilities: {
      experimental: {
        zxcz: {
          surface: "zxcz-v1",
          current_admission_seq: 2,
          protocol_version: "bad protocol with spaces",
          metadata_source: "unknown",
          os: "x".repeat(128),
          max_output_bytes: -1,
          supported_tools: ["INVALID-NAME"],
          git_snapshot: "yes",
        },
      },
    },
  });
  expect(degraded).toEqual({
    surface: "zxcz-v1",
    currentAdmissionSeq: 2,
    gitSnapshot: false,
    multiRepo: false,
  });

  // Rejected/timed-out writes must not leak activeWrites and leave read caching permanently disabled.
  const initHeaders: Array<string | null> = [];
  const transport: typeof fetch = async (_url, init) => {
    const req = JSON.parse(String(init?.body)) as {
      readonly id?: number;
      readonly method: string;
      readonly params?: { readonly name?: string };
    };
    const headers = new Headers(init?.headers);
    if (req.method === "initialize") {
      expect(headers.get("x-webcodex-mcp-project")).toBeNull();
      initHeaders.push(headers.get("x-zxcz-mcp-project"));
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: {},
            experimental: {
              zxcz: {
                surface: "zxcz-v1",
                protocol_version: "1.1",
                current_admission_seq: 1,
                metadata_source: "runner",
                git_snapshot: false,
                multi_repo: false,
              },
            },
          },
        },
      });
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
            "list_project_files",
            "edit_project_files",
            "list_jobs",
            "fence_execution_requests",
          ].map((name) => ({
            name,
            inputSchema: { type: "object", properties: { project: { type: "string" } } },
          })),
        },
      });
    }
    if (req.params?.name === "edit_project_files") {
      return new Response("bad request", { status: 400 });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        structuredContent: { success: true, output: { entries: [] } },
        content: [{ type: "text", text: "ok" }],
      },
    });
  };

  const proxy = await connectWorkspace(binding, "test", transport, { toolTimeoutMs: 5_000 });
  try {
    expect(initHeaders).toEqual([binding.remoteProject]);
    expect(proxy.getCapabilities?.()).toMatchObject({
      surface: "zxcz-v1",
      protocolVersion: "1.1",
      metadataSource: "runner",
    });
    await expect(
      proxy.handle({
        method: "tools/call",
        params: {
          name: "edit_project_files",
          arguments: { changes: [{ path: "a.ts", edits: [{ old_text: "a", new_text: "b" }] }] },
        },
      }),
    ).rejects.toThrow();

    // After failed write settles, activeWrites must be back to 0 so subsequent reads cache normally.
    let runs = 0;
    const readOnce = () =>
      runCachedRemoteGitRead({
        transport,
        mcpEndpoint: binding.mcpEndpoint,
        remoteProject: binding.remoteProject,
        cacheKey: '["localStatus","probe"]',
        callerSignal: new AbortController().signal,
        run: async () => ({ count: ++runs }),
      });
    expect(await readOnce()).toEqual({ count: 1 });
    expect(await readOnce()).toEqual({ count: 1 });
  } finally {
    proxy.close();
  }
});

it("suppresses read caching while an async remote job remains active, restores caching when terminal, and retries past multiple overlapping writes", async () => {
  let jobDone = false;
  const transport: typeof fetch = async (_url, init) => {
    const req = JSON.parse(String(init?.body)) as {
      readonly id?: number;
      readonly method: string;
      readonly params?: { readonly name?: string };
    };
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: {},
            experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
          },
        },
      });
    }
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            "list_project_files",
            "run_shell",
            "observe_jobs",
            "stop_job",
            "list_jobs",
            "fence_execution_requests",
          ].map((name) => ({
            name,
            inputSchema: { type: "object", properties: { project: { type: "string" } } },
          })),
        },
      });
    }
    if (req.params?.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: {
              promoted_to_job: true,
              job_id: "wc_job_async_1",
              execution_state: "running",
              lifecycle: "running",
              terminal: false,
              server_recovery_state: "none",
              current_admission_seq: 2,
            },
            error: null,
          },
          content: [{ type: "text", text: "running" }],
          isError: false,
        },
      });
    }
    if (req.params?.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: {
              items: [
                {
                  index: 0,
                  job_id: "wc_job_async_1",
                  success: true,
                  output: {
                    job_id: "wc_job_async_1",
                    lifecycle: jobDone ? "completed" : "running",
                    terminal: jobDone,
                    server_recovery_state: "none",
                  },
                },
              ],
            },
            error: null,
          },
          content: [{ type: "text", text: "ok" }],
          isError: false,
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        structuredContent: { success: true, output: { entries: [] } },
        content: [{ type: "text", text: "ok" }],
      },
    });
  };

  const proxy = await connectWorkspace(binding, "test", transport);
  try {
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 1" } },
    });
    expect(proxy.hasPendingStopWork?.()).toBe(true);

    // While async job is running, reads must bypass cache and never store intermediate snapshots.
    let reads = 0;
    const readProbe = () =>
      runCachedRemoteGitRead({
        transport,
        mcpEndpoint: binding.mcpEndpoint,
        remoteProject: binding.remoteProject,
        cacheKey: '["localStatus","async-job"]',
        callerSignal: new AbortController().signal,
        run: async () => ({ count: ++reads }),
      });
    expect(await readProbe()).toEqual({ count: 1 });
    expect(await readProbe()).toEqual({ count: 2 });

    // Once job completes via observe_jobs, caching resumes cleanly.
    jobDone = true;
    await proxy.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_async_1" }] } },
    });
    expect(proxy.hasPendingStopWork?.()).toBe(false);
    expect(await readProbe()).toEqual({ count: 3 });
    expect(await readProbe()).toEqual({ count: 3 });
  } finally {
    proxy.close();
  }

  // Retries past two back-to-back overlapping writes and returns post-second-write data.
  let attempt = 0;
  const fresh = await runCachedRemoteGitRead({
    transport,
    mcpEndpoint: binding.mcpEndpoint,
    remoteProject: binding.remoteProject,
    cacheKey: '["localStatus","double-overlap"]',
    callerSignal: new AbortController().signal,
    run: async () => {
      attempt += 1;
      if (attempt <= 2) {
        // Simulate a write completing while attempts 1 and 2 are in-flight.
        const { invalidateRemoteGitCacheForProject } = await import("./RemoteGitCache.ts");
        invalidateRemoteGitCacheForProject(transport, binding.mcpEndpoint, binding.remoteProject);
      }
      return { version: attempt };
    },
  });
  expect(fresh).toEqual({ version: 3 });
});

it("parses zxcz-v1 sub_repo_file_tools capability strictly and fails closed when oversized or malformed", () => {
  const wrap = (extra: Record<string, unknown>) =>
    parseZxczV1InitCapabilities({
      capabilities: {
        experimental: {
          zxcz: {
            surface: "zxcz-v1",
            current_admission_seq: 1,
            ...extra,
          },
        },
      },
    });

  expect(wrap({})?.subRepoFileTools).toBeUndefined();
  expect([...(wrap({ sub_repo_file_tools: [] })?.subRepoFileTools ?? [])]).toEqual([]);
  expect([...(wrap({ sub_repo_file_tools: ["read_files"] })?.subRepoFileTools ?? [])]).toEqual([
    "read_files",
  ]);
  expect([...(wrap({ sub_repo_file_tools: "read_files" })?.subRepoFileTools ?? [])]).toEqual([]);
  expect([
    ...(wrap({ sub_repo_file_tools: ["read_files", "../bad"] })?.subRepoFileTools ?? []),
  ]).toEqual([]);
  const oversized = Array.from({ length: 129 }, (_, idx) => `tool_${idx}`);
  expect([...(wrap({ sub_repo_file_tools: oversized })?.subRepoFileTools ?? [])]).toEqual([]);
});

it("builds canonical X-Zxcz-MCP-* headers only and never emits X-WebCodex-MCP-* headers", () => {
  expect(
    buildZxczMcpHeaders({
      includeProject: true,
      remoteProject: "agent:seattle:repo-a",
      budgetSecs: 12.2,
    }),
  ).toEqual({
    [ZXCZ_MCP_HEADERS.surface]: "zxcz-v1",
    [ZXCZ_MCP_HEADERS.profile]: "direct",
    [ZXCZ_MCP_HEADERS.project]: "agent:seattle:repo-a",
    [ZXCZ_MCP_HEADERS.budgetSecs]: "13",
  });

  expect(
    buildZxczMcpHeaders({
      includeProject: false,
      remoteProject: "agent:seattle:repo-a",
      budgetSecs: 0,
    }),
  ).toEqual({
    [ZXCZ_MCP_HEADERS.surface]: "zxcz-v1",
    [ZXCZ_MCP_HEADERS.profile]: "direct",
  });

  // Non-safe integers (e.g. 1e21 -> "1e+21"), non-finite, and negative values must not emit budget header.
  for (const invalidBudget of [1e21, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY, -5]) {
    expect(buildZxczMcpHeaders({ budgetSecs: invalidBudget })).toEqual({
      [ZXCZ_MCP_HEADERS.surface]: "zxcz-v1",
      [ZXCZ_MCP_HEADERS.profile]: "direct",
    });
  }
  expect(buildZxczMcpHeaders({ budgetSecs: Number.MAX_SAFE_INTEGER })).toEqual({
    [ZXCZ_MCP_HEADERS.surface]: "zxcz-v1",
    [ZXCZ_MCP_HEADERS.profile]: "direct",
    [ZXCZ_MCP_HEADERS.budgetSecs]: String(Number.MAX_SAFE_INTEGER),
  });

  const keys = Object.keys(
    buildZxczMcpHeaders({
      includeProject: true,
      remoteProject: "agent:seattle:repo-a",
      budgetSecs: 30,
    }),
  );
  expect(keys.every((key) => key.startsWith("X-Zxcz-MCP-"))).toBe(true);
});

it("resolves per-tool redaction modes and redacts private/CGNAT/benchmark IPv4 ranges without touching safe/RFC5737 IPs", () => {
  for (const ip of [
    "10.0.0.1",
    "10.255.255.254",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.0.1",
    "192.168.100.42",
    "100.64.0.1",
    "100.99.0.1",
    "100.127.255.254",
    "169.254.169.254",
    "198.18.0.1",
    "198.19.255.254",
  ]) {
    expect(redactHostFingerprintText(`host=${ip}`, { mode: "search" })).not.toContain(ip);
  }
  for (const ip of ["127.0.0.1", "0.0.0.0", "192.0.2.10", "198.51.100.42", "203.0.113.7"]) {
    expect(redactHostFingerprintText(`host=${ip}`, { mode: "strict" })).toContain(ip);
  }

  expect(resolveRemoteToolRedactionMode("read_files")).toBe("source");
  expect(resolveRemoteToolRedactionMode("search_project_texts")).toBe("search");
  expect(resolveRemoteToolRedactionMode("run_shell")).toBe("strict");
  expect(resolveRemoteToolRedactionMode("run_process")).toBe("strict");
  expect(resolveRemoteToolRedactionMode("read_files", { isError: true })).toBe("strict");
  expect(resolveRemoteToolRedactionMode("search_project_texts", { isError: true })).toBe("strict");
});

it("redacts host fingerprints across private/CGNAT IPs, URLs, MACs, non-UTC TZ, and probe headers without false positives", () => {
  const probeOutput = [
    "Linux fixture-runner-host 6.8.0-45-generic #45-Ubuntu SMP x86_64 GNU/Linux",
    "Static hostname: fixture-runner-host",
    "LocalHostName: fixture-mac-box",
    "ComputerName: Fixture Laptop",
    "Machine ID: 4c6e3b1f2a904f7da81c923e01f2b3c4",
    "Hardware UUID: 11223344-5566-7788-99aa-bbccddeeff00",
    "tailscale0 inet 100.88.12.34/32 eth0 10.24.0.9 172.20.4.18 192.168.50.7",
    "server=10.1.2.3:443 ssh: connect to host 10.1.2.4-prod port 22",
    "fatal: ssh://fixture-user@10.1.2.5:22/repo.git ssh://fixture-user@[fd00::1]:22/repo git@runner.example:org/repo.git",
    "win_paths: C:\\Users\\fixture-user\\reports\\fixture-file.txt C:\\Users\\fixture-user\\notes\\a.txt C:\\Users\\fixture-user\\temp\\b.txt",
    "mac_colon=52:54:00:ab:cd:ef link/ether:52:54:00:12:34:56 link/ether:52-54-00-AB-CD-EF",
    'TZ=Asia/Shanghai TZ=:America/Los_Angeles TZ=PST8PDT TZ="CST-8" offset=UTC+8 gmt=GMT-07:00',
    "safe: 127.0.0.1 0.0.0.0 ::1 255.255.255.255 00:00:00:00:00:00 ff-ff-ff-ff-ff-ff",
    "safe_tz: TZ=UTC TZ=Etc/UTC TZ=GMT TZ=Z UTC+0 GMT-00:00",
    'safe_ver: v1.2.3.4 1.2.3.4-beta.1 "version": "10.16.0.1" build SDK 10.16.0.1',
  ].join("\n");

  const strictRedacted = redactHostFingerprintText(probeOutput, { mode: "strict" });
  expect(strictRedacted).not.toMatch(
    /fixture-runner-host|fixture-mac-box|Fixture Laptop|4c6e3b1f2a904f7da81c923e01f2b3c4|11223344-5566-7788-99aa-bbccddeeff00/,
  );
  expect(strictRedacted).not.toMatch(
    /100\.88\.12\.34|10\.24\.0\.9|172\.20\.4\.18|192\.168\.50\.7|10\.1\.2\.3|10\.1\.2\.4|10\.1\.2\.5/,
  );
  expect(strictRedacted).not.toMatch(/fixture-user@|git@runner\.example|fd00::1/);
  expect(strictRedacted).not.toMatch(/fixture-file\.txt|\\reports\\|\\notes\\|\\temp\\/);
  expect(strictRedacted).not.toMatch(/52:54:00:ab:cd:ef|52:54:00:12:34:56|52-54-00-AB-CD-EF/);
  expect(strictRedacted).not.toMatch(
    /Asia\/Shanghai|America\/Los_Angeles|PST8PDT|CST-8|UTC\+8|GMT-07:00/,
  );
  expect(strictRedacted).toContain("127.0.0.1");
  expect(strictRedacted).toContain("0.0.0.0");
  expect(strictRedacted).toContain("::1");
  expect(strictRedacted).toContain("255.255.255.255");
  expect(strictRedacted).toContain("00:00:00:00:00:00");
  expect(strictRedacted).toContain("ff-ff-ff-ff-ff-ff");
  expect(strictRedacted).toContain("TZ=UTC TZ=Etc/UTC TZ=GMT TZ=Z UTC+0 GMT-00:00");
  expect(strictRedacted).toContain(
    'v1.2.3.4 1.2.3.4-beta.1 "version": "10.16.0.1" build SDK 10.16.0.1',
  );

  // Pretty-printed JSON keeps indentation, newlines, and >53-bit integers byte-for-byte intact while redacting string values.
  const prettyJson = [
    "{",
    '  "bigInt": 9007199254740993,',
    '  "hostname": ["fixture-box-1", "fixture-box-2", "fixture-box-3"],',
    '  "stdout": "TZ=:/etc/localtime\\nTZ=\\"PST8PDT\\"\\nPASS\\nPASS",',
    '  "timezone": "PST8PDT",',
    '  "safe_tz": "UTC",',
    '  "version": "10.16.0.1"',
    "}",
  ].join("\n");
  const redactedJsonText = redactHostFingerprintText(prettyJson, { mode: "strict" });
  expect(redactedJsonText).toContain('  "bigInt": 9007199254740993,\n');
  const parsedRedactedJson = JSON.parse(redactedJsonText) as {
    hostname: Array<string>;
    stdout: string;
    timezone: string;
    safe_tz: string;
    version: string;
  };
  expect(parsedRedactedJson.hostname).toEqual(["⟦redacted⟧", "⟦redacted⟧", "⟦redacted⟧"]);
  expect(parsedRedactedJson.stdout).toContain("\nPASS\nPASS");
  expect(parsedRedactedJson.stdout).not.toMatch(/localtime|PST8PDT/);
  expect(parsedRedactedJson.timezone).toBe("⟦redacted⟧");
  expect(parsedRedactedJson.safe_tz).toBe("UTC");
  expect(parsedRedactedJson.version).toBe("10.16.0.1");

  // Numeric runnerId must redact JSON string values without corrupting unquoted JSON number literals
  // in file/diff modes, while strict metadata/error redaction always redacts numeric runnerIds (even in JSON).
  const numericRunnerPolicy = workspacePolicy({ ...binding, runnerId: "9007199254740993" });
  const numericJson =
    '{"display id": 9007199254740993, "id": [9007199254740993], "pair": [1, 9007199254740993], "runner": "9007199254740993"}';
  const sourceNumericJson = numericRunnerPolicy.redact(numericJson, {
    reversible: false,
    mode: "source",
  }) as string;
  expect(sourceNumericJson).toContain('"display id": 9007199254740993');
  expect(sourceNumericJson).toContain('"id": [9007199254740993]');
  const parsedNumeric = JSON.parse(sourceNumericJson) as { runner: string };
  expect(parsedNumeric.runner).toBe("⟦redacted⟧");

  // Strict metadata/gateway error redaction must redact both bare and JSON-embedded numeric runnerIds.
  expect(numericRunnerPolicy.redactMetadata("9007199254740993")).toBe("⟦redacted⟧");
  expect(
    JSON.parse(numericRunnerPolicy.redactMetadata('{"id":9007199254740993}') as string),
  ).toEqual({ id: "⟦redacted⟧" });
  expect(
    numericRunnerPolicy.redact("9007199254740993", { reversible: false, mode: "source" }),
  ).toBe("9007199254740993");
  const diffHunk = [
    '+  "display id": 9007199254740993,',
    '+  "split"',
    "+  : 9007199254740993,",
    '+  "id": [9007199254740993],',
    '+  "pair": [1, 9007199254740993],',
    '+  "quoted": "[9007199254740993, 1]",',
    '+  "runner": "9007199254740993",',
    "+  9007199254740993",
  ].join("\n");
  const redactedDiffHunk = numericRunnerPolicy.redact(diffHunk, {
    reversible: false,
    mode: "source",
  }) as string;
  expect(redactedDiffHunk).toContain('+  "display id": 9007199254740993,');
  expect(redactedDiffHunk).toContain("+  : 9007199254740993,");
  expect(redactedDiffHunk).toContain('+  "id": [9007199254740993],');
  expect(redactedDiffHunk).toContain('+  "pair": [1, 9007199254740993],');
  expect(redactedDiffHunk).toContain('+  "quoted": "[⟦redacted⟧, 1]",');
  expect(redactedDiffHunk).toContain('+  "runner": "⟦redacted⟧",');
  expect(redactedDiffHunk).toContain("+  9007199254740993");

  // Mixed +/- unified diff hunks ignore opposite-side lines when checking the preceding JSON punctuation.
  const mixedDiffHunk = [
    "@@ -1,4 +1,4 @@",
    '  "id":',
    "-  1",
    "+  9007199254740993",
    '  "items": [',
    "-  1",
    "+  9007199254740993",
    "  ]",
  ].join("\n");
  const redactedMixedDiffHunk = numericRunnerPolicy.redact(mixedDiffHunk, {
    reversible: false,
    mode: "source",
  }) as string;
  expect(redactedMixedDiffHunk).toBe(mixedDiffHunk);

  // Leading newline before a numeric runnerId must terminate without looping.
  expect(
    numericRunnerPolicy.redact("\n9007199254740993\ntrailing", {
      reversible: false,
      mode: "source",
    }),
  ).toBe("\n9007199254740993\ntrailing");

  // JSON object keys carrying endpoints, runnerId, or host paths are redacted in both strict and reversible modes.
  const sensitiveKeysJson = `{"${binding.mcpEndpoint}":"failed","9007199254740993":"err","/Users/fixture-user/app":1}`;
  const strictRedactedKeys = numericRunnerPolicy.redactMetadata(sensitiveKeysJson) as string;
  expect(strictRedactedKeys).not.toContain(binding.mcpEndpoint);
  expect(strictRedactedKeys).not.toContain("9007199254740993");
  expect(strictRedactedKeys).not.toContain("/Users/fixture-user/app");
  expect(() => JSON.parse(strictRedactedKeys)).not.toThrow();
  expect(Object.keys(JSON.parse(strictRedactedKeys) as Record<string, unknown>)).toHaveLength(3);

  // Irreversible redaction deduplicates colliding sensitive keys so JSON.parse keeps every member.
  const multiPrivateIpKeys = '{"10.0.0.1":"a","10.0.0.2":"b","10.0.0.3":"c"}';
  const redactedMultiKeys = JSON.parse(
    numericRunnerPolicy.redactMetadata(multiPrivateIpKeys) as string,
  ) as Record<string, string>;
  expect(Object.values(redactedMultiKeys)).toEqual(["a", "b", "c"]);
  expect(Object.keys(redactedMultiKeys)).toEqual(["⟦redacted⟧", "⟦redacted#2⟧", "⟦redacted#3⟧"]);

  // Pre-scanned original keys prevent later literal "⟦redacted⟧"/"⟦redacted#2⟧" keys from overwriting earlier redacted keys.
  const collidingLiteralKeys = '{"10.0.0.1":1,"10.0.0.2":2,"⟦redacted⟧":3,"⟦redacted#2⟧":4}';
  const redactedCollidingKeys = JSON.parse(
    numericRunnerPolicy.redactMetadata(collidingLiteralKeys) as string,
  ) as Record<string, number>;
  expect(Object.keys(redactedCollidingKeys)).toHaveLength(4);
  expect(Object.values(redactedCollidingKeys).toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4]);

  // 20,000 colliding private IP keys deduplicate in linear O(N) time with zero member loss.
  const manyIpKeysJson = `{${Array.from(
    { length: 20_000 },
    (_, idx) => `"10.0.${Math.floor(idx / 256)}.${idx % 256}":${idx}`,
  ).join(",")}}`;
  const redactedManyIpKeys = JSON.parse(
    numericRunnerPolicy.redactMetadata(manyIpKeysJson) as string,
  ) as Record<string, number>;
  expect(Object.keys(redactedManyIpKeys)).toHaveLength(20_000);

  const reversibleRedactedKeys = numericRunnerPolicy.redact(sensitiveKeysJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(reversibleRedactedKeys).not.toContain(binding.mcpEndpoint);
  expect(reversibleRedactedKeys).not.toContain("9007199254740993");
  expect(reversibleRedactedKeys).not.toContain("/Users/fixture-user/app");
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "keys.json",
          edits: [{ old_text: reversibleRedactedKeys, new_text: reversibleRedactedKeys }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "keys.json",
        edits: [{ old_text: sensitiveKeysJson, new_text: sensitiveKeysJson }],
      },
    ],
  });

  const reversibleNumericJson = numericRunnerPolicy.redact(numericJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(reversibleNumericJson).toContain('"display id": 9007199254740993');
  expect(reversibleNumericJson).toContain('"id": [9007199254740993]');
  expect(reversibleNumericJson).toContain('"pair": [1, 9007199254740993]');
  expect(reversibleNumericJson).toMatch(/"runner": "__WS_[0-9a-f]{36}__"/);
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "data.json",
          edits: [{ old_text: reversibleNumericJson, new_text: reversibleNumericJson }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [{ path: "data.json", edits: [{ old_text: numericJson, new_text: numericJson }] }],
  });

  // Cross-field host username correlation works for both reversible (even with escaped slashes) and irreversible JSON.
  const crossFieldUserJson = '{"path": "/Users/fixture-user/app.ts", "owner": "fixture-user"}';
  const irreversibleUserJson = numericRunnerPolicy.redactMetadata(crossFieldUserJson) as string;
  expect(JSON.parse(irreversibleUserJson)).toEqual({
    path: "⟦redacted⟧",
    owner: "⟦redacted⟧",
  });
  const escapedSlashUserJson = '{"path":"\\/Users\\/fixture-user\\/app","owner":"fixture-user"}';
  const reversibleUserJson = numericRunnerPolicy.redact(escapedSlashUserJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(reversibleUserJson).not.toContain("fixture-user");
  expect(reversibleUserJson).toMatch(/"owner":"__WS_[0-9a-f]{36}__"/);
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "owner.json",
          edits: [{ old_text: reversibleUserJson, new_text: reversibleUserJson }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "owner.json",
        edits: [{ old_text: escapedSlashUserJson, new_text: escapedSlashUserJson }],
      },
    ],
  });

  // Reversible JSON upgrades error/message fields to strict and round-trips byte-for-byte.
  const strictFieldJson = '{"message":"Static hostname: fixture-box"}';
  const maskedStrictFieldJson = numericRunnerPolicy.redact(strictFieldJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedStrictFieldJson).not.toContain("fixture-box");
  expect(maskedStrictFieldJson).toMatch(/^\{"message":"Static hostname: __WS_[0-9a-f]{36}__"\}$/);
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "msg.json",
          edits: [{ old_text: maskedStrictFieldJson, new_text: maskedStrictFieldJson }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      { path: "msg.json", edits: [{ old_text: strictFieldJson, new_text: strictFieldJson }] },
    ],
  });

  // Reversible JSON with TZ=:/etc/localtime (and escaped slashes) never double-redacts the sentinel
  // and round-trips byte-for-byte through edit_project_files.
  const tzJsonSource = '{"env":"TZ=:/etc/localtime","escaped":"TZ=:\\/etc\\/localtime"}';
  const maskedTzJson = numericRunnerPolicy.redact(tzJsonSource, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedTzJson).not.toContain("/etc/localtime");
  expect(maskedTzJson).not.toContain("\\/etc\\/localtime");
  expect(maskedTzJson).toMatch(
    /^\{"env":"TZ=:__WS_[0-9a-f]{36}__","escaped":"TZ=:__WS_[0-9a-f]{36}__"\}$/,
  );
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "tz.json",
          edits: [{ old_text: maskedTzJson, new_text: maskedTzJson }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [{ path: "tz.json", edits: [{ old_text: tzJsonSource, new_text: tzJsonSource }] }],
  });

  // Unicode-escaped placeholder lookalike inside a JSON string cannot collide with the per-call CSPRNG sentinel.
  const escapedLookalikeJson =
    '{"note":"\\u005f\\u005fWS_000000000000000000000000000000000000__ /Users/fixture-user/app"}';
  const maskedLookalikeJson = numericRunnerPolicy.redact(escapedLookalikeJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedLookalikeJson).not.toContain("/Users/fixture-user/app");
  expect(maskedLookalikeJson).toContain("\\u005f\\u005fWS_000000000000000000000000000000000000__");
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "lookalike.json",
          edits: [{ old_text: maskedLookalikeJson, new_text: maskedLookalikeJson }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "lookalike.json",
        edits: [{ old_text: escapedLookalikeJson, new_text: escapedLookalikeJson }],
      },
    ],
  });

  // 8-hex sentinel indices handle >65,536 (>0xffff) matches inside a single JSON string without overflow.
  const largeTokenCount = 65_537;
  const largeRepeatJson = `{"ips":"${Array.from({ length: largeTokenCount }, () => "10.1.2.3").join(" ")}"}`;
  const maskedLargeJson = numericRunnerPolicy.redact(largeRepeatJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedLargeJson).not.toContain("10.1.2.3");
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "large.json",
          edits: [{ old_text: maskedLargeJson, new_text: maskedLargeJson }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "large.json",
        edits: [{ old_text: largeRepeatJson, new_text: largeRepeatJson }],
      },
    ],
  });

  // A 40-hex __WS_...__ substring in user content must never bypass host path redaction,
  // and a path containing a binding remoteProject must be fully redacted and round-trip cleanly.
  const user40HexPathJson =
    '{"p":"/Users/fixture-user/__WS_0123456789abcdef0123456789abcdef00000000__/secret"}';
  const maskedUser40HexPath = numericRunnerPolicy.redact(user40HexPathJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedUser40HexPath).not.toContain("/Users/fixture-user/");
  expect(maskedUser40HexPath).not.toContain("secret");
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "p40.json",
          edits: [{ old_text: maskedUser40HexPath, new_text: maskedUser40HexPath }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "p40.json",
        edits: [{ old_text: user40HexPathJson, new_text: user40HexPathJson }],
      },
    ],
  });

  const adjacentBindingPathJson = `{"p":"/Users/fixture-user/${binding.remoteProject}/file.ts"}`;
  const maskedAdjacentBindingPath = numericRunnerPolicy.redact(adjacentBindingPathJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedAdjacentBindingPath).not.toContain("/Users/fixture-user/");
  expect(maskedAdjacentBindingPath).not.toContain(binding.remoteProject);
  expect(maskedAdjacentBindingPath).not.toContain("file.ts");
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "adj.json",
          edits: [{ old_text: maskedAdjacentBindingPath, new_text: maskedAdjacentBindingPath }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "adj.json",
        edits: [{ old_text: adjacentBindingPathJson, new_text: adjacentBindingPathJson }],
      },
    ],
  });

  // Literal "⟦redacted⟧" inside a host path must never bypass host path redaction (irreversible or reversible).
  const literalRedactedPath = "/Users/fixture-user/⟦redacted⟧/secret.txt";
  expect(numericRunnerPolicy.redactMetadata(literalRedactedPath)).not.toContain(
    "/Users/fixture-user",
  );
  const maskedLiteralRedactedPath = numericRunnerPolicy.redact(literalRedactedPath, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedLiteralRedactedPath).not.toContain("/Users/fixture-user");
  expect(maskedLiteralRedactedPath).not.toContain("secret.txt");
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "lit.txt",
          edits: [{ old_text: maskedLiteralRedactedPath, new_text: maskedLiteralRedactedPath }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "lit.txt",
        edits: [{ old_text: literalRedactedPath, new_text: literalRedactedPath }],
      },
    ],
  });

  // Binding remoteProject embedded in a host path or SCP host must never leave host path/user unredacted,
  // and reversible plain-text + JSON modes must round-trip cleanly in a single unmask pass.
  const projBindingPolicy = workspacePolicy({ ...binding, remoteProject: "my-proj" });
  const projPathText = "/Users/fixture-user/my-proj/secret.txt";
  const projScpText = "fixture-alice@my-proj:org/repo.git";
  expect(projBindingPolicy.redactMetadata(projPathText)).not.toContain("/Users/fixture-user");
  expect(projBindingPolicy.redactMetadata(projScpText)).not.toContain("fixture-alice@");
  const maskedProjPath = projBindingPolicy.redact(projPathText, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedProjPath).not.toContain("/Users/fixture-user");
  expect(maskedProjPath).not.toContain("secret.txt");
  const maskedProjScp = projBindingPolicy.redact(projScpText, {
    reversible: true,
    mode: "strict",
  }) as string;
  expect(maskedProjScp).not.toContain("fixture-alice@");
  expect(
    projBindingPolicy.args("edit_project_files", {
      changes: [
        {
          path: "proj.txt",
          edits: [
            { old_text: maskedProjPath, new_text: maskedProjPath },
            { old_text: maskedProjScp, new_text: maskedProjScp },
          ],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "proj.txt",
        edits: [
          { old_text: projPathText, new_text: projPathText },
          { old_text: projScpText, new_text: projScpText },
        ],
      },
    ],
  });

  // Binding remoteProject as only a substring of composite hostnames/users must still redact the full identity
  // with zero leftover suffixes in strict, plain reversible, and JSON reversible modes.
  const compositeSamples = [
    "fixture-alice@my-proj-east:org/repo.git",
    "fixture-alice@east.example:my-proj/repo.git",
    "fixture-alice@my-proj-east:my-proj/repo.git",
    "my-proj-alice@east.internal:org/repo.git",
    "ssh://fixture-alice@my-proj-east:2222/org/repo.git",
    "HOSTNAME=my-proj-east",
    "HostName: my-proj-east",
    "Linux my-proj-east 6.1.0",
    "USER=my-proj-alice",
    "uid=1000(my-proj-alice)",
  ];
  const compositeBlock = compositeSamples.join("\n");
  const strictComposite = projBindingPolicy.redactMetadata(compositeBlock) as string;
  expect(strictComposite).not.toMatch(
    /fixture-alice|my-proj|-east|-alice|east\.internal|east\.example/,
  );
  const plainRevComposite = projBindingPolicy.redact(compositeBlock, {
    reversible: true,
    mode: "strict",
  }) as string;
  expect(plainRevComposite).not.toMatch(
    /fixture-alice|my-proj|-east|-alice|east\.internal|east\.example/,
  );
  const jsonComposite = JSON.stringify({ message: compositeBlock });
  const jsonRevComposite = projBindingPolicy.redact(jsonComposite, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(jsonRevComposite).not.toMatch(
    /fixture-alice|my-proj|-east|-alice|east\.internal|east\.example/,
  );
  expect(
    projBindingPolicy.args("edit_project_files", {
      changes: [
        {
          path: "comp.txt",
          edits: [{ old_text: plainRevComposite, new_text: plainRevComposite }],
        },
        {
          path: "comp.json",
          edits: [{ old_text: jsonRevComposite, new_text: jsonRevComposite }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      { path: "comp.txt", edits: [{ old_text: compositeBlock, new_text: compositeBlock }] },
      { path: "comp.json", edits: [{ old_text: jsonComposite, new_text: jsonComposite }] },
    ],
  });

  // Plain-text reversible mode uses transient non-word sentinels so long composite hostnames
  // (up to 64 chars) never overflow or split __WS_...__ mid-placeholder, and composite FQDNs redact whole.
  const longUname = `Linux east-my-proj-${"a".repeat(39)} 6.1.0`;
  const longComputerName = `ComputerName: ${"a".repeat(50)}-my-proj`;
  const over64ComputerName = `ComputerName: ${"b".repeat(60)}-my-proj-tail`;
  const compositeFqdn = "east-my-proj.ts.net";
  const longCompositeText = [longUname, longComputerName, over64ComputerName, compositeFqdn].join(
    "\n",
  );
  const strictLongComposite = projBindingPolicy.redactMetadata(longCompositeText) as string;
  expect(strictLongComposite).not.toContain("my-proj");
  expect(strictLongComposite).not.toContain("east-");
  expect(strictLongComposite).not.toContain(".ts.net");
  const maskedLongComposite = projBindingPolicy.redact(longCompositeText, {
    reversible: true,
    mode: "strict",
  }) as string;
  expect(maskedLongComposite).not.toContain("my-proj");
  expect(maskedLongComposite).not.toContain("east-");
  expect(maskedLongComposite).not.toContain(".ts.net");
  expect(
    projBindingPolicy.args("edit_project_files", {
      changes: [
        {
          path: "long.txt",
          edits: [{ old_text: maskedLongComposite, new_text: maskedLongComposite }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      { path: "long.txt", edits: [{ old_text: longCompositeText, new_text: longCompositeText }] },
    ],
  });

  // Valid JSON with 4-backslash and 2-backslash Windows paths (including single-letter n/r/t dirs)
  // round-trips byte-for-byte through reversible read_files -> edit_project_files.
  const winJsonSource = [
    "{",
    '  "win2": "C:\\\\Users\\\\fixture-user\\\\n\\\\file.txt\\nPASS",',
    '  "win4": "C:\\\\\\\\Users\\\\\\\\fixture-user\\\\\\\\r\\\\\\\\t\\\\\\\\file.txt\\\\nPASS"',
    "}",
  ].join("\n");
  const maskedWinJson = numericRunnerPolicy.redact(winJsonSource, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedWinJson).not.toContain("fixture-user");
  expect(maskedWinJson).not.toContain("file.txt");
  expect(maskedWinJson).toContain("\\nPASS");
  expect(maskedWinJson).toContain("\\\\nPASS");
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "win.json",
          edits: [{ old_text: maskedWinJson, new_text: maskedWinJson }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [{ path: "win.json", edits: [{ old_text: winJsonSource, new_text: winJsonSource }] }],
  });

  // Binding runnerId matching version IPv4 or UTC must never bypass redaction via field exemptions.
  const ipRunnerPolicy = workspacePolicy({ ...binding, runnerId: "10.16.0.1" });
  expect(ipRunnerPolicy.redactMetadata('{"version": "10.16.0.1"}')).toBe(
    '{"version": "⟦redacted⟧"}',
  );
  const utcRunnerPolicy = workspacePolicy({ ...binding, runnerId: "UTC" });
  expect(utcRunnerPolicy.redactMetadata('{"runner": "UTC"}')).toBe('{"runner": "⟦redacted⟧"}');

  // 500 distinct synthetic usernames across 500 fields redact in O(N) time via single-pass token lookup.
  const manyUsersObj: Record<string, string> = {};
  for (let idx = 1; idx <= 500; idx += 1) {
    const uname = `synth-user-${String(idx).padStart(4, "0")}`;
    manyUsersObj[`p${idx}`] = `/Users/${uname}/a`;
    manyUsersObj[`u${idx}`] = uname;
  }
  const manyUsersJson = JSON.stringify(manyUsersObj);
  const redactedManyUsers = numericRunnerPolicy.redactMetadata(manyUsersJson) as string;
  expect(redactedManyUsers).not.toContain("synth-user-0001");
  expect(redactedManyUsers).not.toContain("synth-user-0250");
  expect(redactedManyUsers).not.toContain("synth-user-0500");

  // Reversible read_files JSON containing "token" or "env" keys stays 100% byte-reversible.
  const revCredSourceJson = '{"token":"fixture","env":"TZ=:/etc/localtime"}';
  const maskedRevCredJson = numericRunnerPolicy.redact(revCredSourceJson, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(maskedRevCredJson).toContain('"token":"fixture"');
  expect(maskedRevCredJson).not.toContain("/etc/localtime");
  expect(
    numericRunnerPolicy.args("edit_project_files", {
      changes: [
        {
          path: "revcred.json",
          edits: [{ old_text: maskedRevCredJson, new_text: maskedRevCredJson }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "revcred.json",
        edits: [{ old_text: revCredSourceJson, new_text: revCredSourceJson }],
      },
    ],
  });

  const codeSnippet = [
    'const listen = "127.0.0.1:5173";',
    'const bindAll = "0.0.0.0";',
    'const ipv6Loop = "::1";',
    'const pkgVersion = "1.2.3.4";',
    'const sdkVersion = { version: "10.16.0.1" };',
    'const tag = "v1.2.3.4";',
    'const defaultZone = "Asia/Shanghai";',
    'const leakedEnv = "TZ=Asia/Shanghai";',
    'const leakedApiCidr = "api=10.16.0.1/24";',
    'const leakedBench = "nameserver 198.18.0.1";',
    'const leakedUrl = "http://10.20.30.40:8080/api";',
    'const leakedLan = "100.99.88.77";',
    'const leakedMac = "aa-bb-cc-dd-ee-ff";',
  ].join("\n");

  const searchRedacted = redactHostFingerprintText(codeSnippet, { mode: "search" });
  expect(searchRedacted).toContain('const listen = "127.0.0.1:5173";');
  expect(searchRedacted).toContain('const bindAll = "0.0.0.0";');
  expect(searchRedacted).toContain('const ipv6Loop = "::1";');
  expect(searchRedacted).toContain('const pkgVersion = "1.2.3.4";');
  expect(searchRedacted).toContain('const sdkVersion = { version: "10.16.0.1" };');
  expect(searchRedacted).toContain('const tag = "v1.2.3.4";');
  expect(searchRedacted).toContain('const defaultZone = "Asia/Shanghai";');
  expect(searchRedacted).not.toContain("TZ=Asia/Shanghai");
  expect(searchRedacted).not.toContain("10.16.0.1/24");
  expect(searchRedacted).not.toContain("198.18.0.1");
  expect(searchRedacted).not.toContain("10.20.30.40");
  expect(searchRedacted).not.toContain("100.99.88.77");
  expect(searchRedacted).not.toContain("aa-bb-cc-dd-ee-ff");
});

it("keeps TZ=:/etc/localtime reversible without double-redaction and upgrades structuredContent.success=false to strict end-to-end", async () => {
  const policy = workspacePolicy(binding);
  const tzSource =
    "const zone = 'TZ=:/etc/localtime'; const api = 'http://10.20.30.40:8080'; const p = '/Users/fixture-user/seattle/app.ts'; const win = \"C:\\\\Users\\\\fixture-user\\\\n\\\\file.txt\\nPASS\"; const win2 = \"C:\\\\\\\\Users\\\\\\\\fixture-user\\\\\\\\n\\\\\\\\file.txt\\\\nPASS\";";
  const masked = policy.redact(tzSource, { reversible: true, mode: "source" }) as string;
  expect(masked).not.toContain("/etc/localtime");
  expect(masked).not.toContain("10.20.30.40");
  expect(masked).not.toContain("seattle");
  expect(masked).not.toContain("file.txt");
  expect(masked).toContain("\\nPASS");
  expect(masked).toContain("\\\\nPASS");
  expect(masked).toMatch(
    /^const zone = 'TZ=:__WS_[0-9a-f]{36}__'; const api = 'http:\/\/__WS_[0-9a-f]{36}__:8080'; const p = '__WS_[0-9a-f]{36}__'; const win = "__WS_[0-9a-f]{36}__\\nPASS"; const win2 = "__WS_[0-9a-f]{36}__\\\\nPASS";$/,
  );
  expect(
    policy.args("edit_project_files", {
      changes: [{ path: "tz.ts", edits: [{ old_text: masked, new_text: masked }] }],
    }),
  ).toMatchObject({
    changes: [{ path: "tz.ts", edits: [{ old_text: tzSource, new_text: tzSource }] }],
  });

  let gitStatusCalls = 0;
  let capturedEditArgs: Record<string, unknown> | undefined;
  const businessJsonFixture =
    '{"success":false,"token":"keep_business_token","path":"/Users/fixture-user/src/a.ts"}';
  const proxy = await connectWorkspace(binding, "test", async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (req.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: {},
            experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
          },
        },
      });
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            {
              name: "get_git_status",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "read_files",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "edit_project_files",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "list_jobs",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "fence_execution_requests",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
          ],
        },
      });
    }
    if (req.params?.name === "read_files") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: businessJsonFixture }],
        },
      });
    }
    if (req.params?.name === "edit_project_files") {
      capturedEditArgs = req.params.arguments;
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "edited" }] },
      });
    }
    gitStatusCalls += 1;
    if (gitStatusCalls === 1) {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    }
    if (gitStatusCalls === 3) {
      // Outer success: true with nested output.error must still upgrade get_git_status to strict mode.
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: { error: "fatal: auth failed" },
          },
          content: [{ type: "text", text: "fatal: password=nested_out_err_sec5" }],
        },
      });
    }
    if (gitStatusCalls === 4) {
      // Outer structuredContent: { success: true } with error envelope in content[1].text must upgrade to strict.
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: { success: true },
          content: [
            { type: "text", text: "status preamble" },
            { type: "text", text: '{"success":false,"output":"fatal: password=str_out_err_sec5"}' },
          ],
        },
      });
    }
    if (gitStatusCalls === 5) {
      // Outer structuredContent.output as a serialized JSON error string must also upgrade to strict.
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            success: true,
            output: '{"error":"git failed"}',
          },
          content: [{ type: "text", text: "fatal: token=json_str_out_sec6" }],
        },
      });
    }
    // Structured failure with object error and no top-level isError must still upgrade to strict redaction,
    // scrubbing serialized JSON credentials and inline Cookie headers in content[].text.
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        structuredContent: {
          success: false,
          output: {},
          error: { code: "E_GIT", message: "git status failed" },
        },
        content: [
          {
            type: "text",
            text: "Static hostname: fixture-box\nMachine ID: 4c6e3b1f2a904f7da81c923e01f2b3c4",
          },
          {
            type: "text",
            text: '{"error":"failed","authorization":"Bearer strict_auth_sec1","cookie":"sid=strict_cookie_sec2","set-cookie":["sc1=sec3",null,"sc2=sec4"],"nested":{"password":"pw_sec5","token":"tok_sec6"},"env":{"CUSTOM_KEY":"env_sec7","NODE_ENV":"production"}}',
          },
          {
            type: "text",
            text: 'Failed payload: {"authorization":"Bearer pre_sec8","cookie":["c_sec9",null,"c_sec10"]}\nCookie: k="line_sec11"',
          },
          {
            type: "text",
            text: '{"token": 987654321, "nested": {"password": 123456}}',
          },
          {
            type: "text",
            text:
              'Failed: {"env":{"CUSTOM_ENV":"env_sub_sec1","PIN":4321,"NODE_ENV":"production"},"token":{"access":"obj_tok_sec2","code":8888},"num_token_err":{"secret":7777}}\n' +
              'token=plain_tok_sec3 password="plain_pw_sec4" secret=plain_sec5 after_observation_token=obs_keep_123\n' +
              'password="$VAR" token="${API_TOKEN}" secret=\'$MY_SEC\' password=$BARE_VAR token=${API_TOKEN} ' +
              '{"note":"token=${API_TOKEN}"} {"note":"password="} {"note":"secret=O\'Reilly_sec"} {"note":"secret=\\"unclosed_sec"} ' +
              'password="$2b$12$bcrypthashsecret123456" secret="${DB_PASS:-fallback_inline_sec}" ' +
              "secret=${DB_PASS:-bare_fallback_sec} " +
              "secret=${DB_PASS:-\"quoted_fallback_sec1\"} secret=${DB_PASS:-'sq_fallback_sec2'} " +
              'secret="${DB_PASS:-"nested_dq_fallback_sec1"}" secret="${DB_PASS:-\'nested_sq_space_sec2\'}" ' +
              "password=barepre'mid space sec3'baresuf password=O'Reilly_bare_ap_sec4 " +
              'password="$VAR"concat_suffix_sec3 token=${API_TOKEN}concat_tok_sec4\n' +
              'Failed: {"log":"secret=\\"${DB_PASS:-\\"brace}inside_sec1\\"}_tail_sec2\\""} ' +
              '{"log2":"secret=\\"${DB_PASS:-\\\\\\"brace}esc3_sec1\\\\\\"}_tail3_sec2\\""}\n' +
              "password=O'Reilly_ap_sec3 note='keep_diag_note' msg=couldn't\n" +
              "password=O'Reilly_ap_sec4 'keep_trailing_quoted'\n" +
              "password=O'Reilly_ap_sec5 couldn't connect\n" +
              "password=barepre'mid space=fixture_eq_sec1'baresuf\n" +
              "password=barepre'mid space=fixture_eq_sec2'baresuf msg=\"O'Reilly\" note='keep_after_eq_quote'\n" +
              'password=barepre\'mid "quote token=inner_sec1\'baresuf_sec2 note="keep_dq_diag"\n' +
              'Failed: {"log":"password=barepre\'mid \\"quote token=inner_json_sec1\'baresuf_json_sec2 note=\\"keep_json_dq_diag\\""}\n' +
              "password=barepre'mid secret_hidden_trunc1'baresuf_trunc1 note=\"truncated\n" +
              "password=barepre'mid \"quote_trunc2'baresuf_trunc2 note=\"truncated\n" +
              "password=barepre'mid \"quote_trunc5'baresuf_trunc5 note= \"truncated_spaced\n" +
              "password=barepre'mid \"quote_trunc6'baresuf_trunc6 \"truncated_bare_arg\n" +
              "password=O'Reilly_trunc3 msg=\"foo ' bar\"\n" +
              "password=O'Reilly_trunc4 msg=\"foo ' \"\n" +
              'password="$VAR!\n' +
              'password="$VAR\\"\n' +
              "token='$API_TOKEN!",
          },
        ],
      },
    });
  });

  try {
    const res = (await proxy.handle({
      method: "tools/call",
      params: { name: "get_git_status", arguments: {} },
    })) as { content: Array<{ text: string }> };
    expect(res.content[0]!.text).not.toContain("fixture-box");
    expect(res.content[0]!.text).not.toContain("4c6e3b1f2a904f7da81c923e01f2b3c4");
    const jsonErrText = res.content[1]!.text;
    expect(jsonErrText).not.toContain("strict_auth_sec1");
    expect(jsonErrText).not.toContain("strict_cookie_sec2");
    expect(jsonErrText).not.toContain("sc1=sec3");
    expect(jsonErrText).not.toContain("sc2=sec4");
    expect(jsonErrText).not.toContain("pw_sec5");
    expect(jsonErrText).not.toContain("tok_sec6");
    expect(jsonErrText).not.toContain("env_sec7");
    expect(jsonErrText).toContain('"NODE_ENV":"production"');
    const mixedErrText = res.content[2]!.text;
    expect(mixedErrText).not.toContain("pre_sec8");
    expect(mixedErrText).not.toContain("c_sec9");
    expect(mixedErrText).not.toContain("c_sec10");
    expect(mixedErrText).not.toContain("line_sec11");
    const numericCredText = res.content[3]!.text;
    const numericCredMatch = numericCredText.match(
      /^<zxcz_untrusted_data tool="get_git_status" nonce="[0-9a-f]{16}">([\s\S]*)<\/zxcz_untrusted_data>$/,
    );
    expect(numericCredMatch).not.toBeNull();
    expect(JSON.parse(numericCredMatch![1]!)).toEqual({
      token: "⟦redacted⟧",
      nested: { password: "⟦redacted⟧" },
    });
    const prefixedMixedText = res.content[4]!.text;
    expect(prefixedMixedText).not.toContain("env_sub_sec1");
    expect(prefixedMixedText).not.toContain("4321");
    expect(prefixedMixedText).toContain('"NODE_ENV":"production"');
    expect(prefixedMixedText).not.toContain("obj_tok_sec2");
    expect(prefixedMixedText).not.toContain("8888");
    expect(prefixedMixedText).not.toContain("7777");
    expect(prefixedMixedText).not.toContain("plain_tok_sec3");
    expect(prefixedMixedText).not.toContain("plain_pw_sec4");
    expect(prefixedMixedText).not.toContain("plain_sec5");
    expect(prefixedMixedText).toContain("after_observation_token=obs_keep_123");
    expect(prefixedMixedText).toContain('password="$VAR"');
    expect(prefixedMixedText).toContain('token="${API_TOKEN}"');
    expect(prefixedMixedText).toContain("secret='$MY_SEC'");
    expect(prefixedMixedText).toContain("password=$BARE_VAR");
    expect(prefixedMixedText).toContain("token=${API_TOKEN}");
    expect(prefixedMixedText).toContain('{"note":"token=${API_TOKEN}"}');
    expect(prefixedMixedText).toContain('{"note":"password="}');
    expect(prefixedMixedText).toContain('{"note":"secret=[redacted-secret]"}');
    expect(prefixedMixedText).not.toContain("Reilly_sec");
    expect(prefixedMixedText).not.toContain("unclosed_sec");
    expect(prefixedMixedText).not.toContain("bcrypthashsecret123456");
    expect(prefixedMixedText).not.toContain("fallback_inline_sec");
    expect(prefixedMixedText).not.toContain("bare_fallback_sec");
    expect(prefixedMixedText).not.toContain("quoted_fallback_sec1");
    expect(prefixedMixedText).not.toContain("sq_fallback_sec2");
    expect(prefixedMixedText).not.toContain("nested_dq_fallback_sec1");
    expect(prefixedMixedText).not.toContain("nested_sq_space_sec2");
    expect(prefixedMixedText).not.toContain("barepre");
    expect(prefixedMixedText).not.toContain("mid space sec3");
    expect(prefixedMixedText).not.toContain("baresuf");
    expect(prefixedMixedText).not.toContain("O'Reilly_bare_ap_sec4");
    expect(prefixedMixedText).not.toContain("concat_suffix_sec3");
    expect(prefixedMixedText).not.toContain("concat_tok_sec4");
    expect(prefixedMixedText).not.toContain("brace}inside_sec1");
    expect(prefixedMixedText).not.toContain("_tail_sec2");
    expect(prefixedMixedText).not.toContain("brace}esc3_sec1");
    expect(prefixedMixedText).not.toContain("_tail3_sec2");
    expect(prefixedMixedText).not.toContain("O'Reilly_ap_sec3");
    expect(prefixedMixedText).toContain("note='keep_diag_note' msg=couldn't");
    expect(prefixedMixedText).not.toContain("O'Reilly_ap_sec4");
    expect(prefixedMixedText).toContain("'keep_trailing_quoted'");
    expect(prefixedMixedText).not.toContain("O'Reilly_ap_sec5");
    expect(prefixedMixedText).toContain("couldn't connect");
    expect(prefixedMixedText).not.toContain("fixture_eq_sec1");
    expect(prefixedMixedText).not.toContain("fixture_eq_sec2");
    expect(prefixedMixedText).toContain("msg=\"O'Reilly\" note='keep_after_eq_quote'");
    expect(prefixedMixedText).not.toContain("inner_sec1");
    expect(prefixedMixedText).not.toContain("baresuf_sec2");
    expect(prefixedMixedText).toContain('note="keep_dq_diag"');
    expect(prefixedMixedText).not.toContain("inner_json_sec1");
    expect(prefixedMixedText).not.toContain("baresuf_json_sec2");
    expect(prefixedMixedText).toContain('note=\\"keep_json_dq_diag\\"');
    expect(prefixedMixedText).not.toContain("secret_hidden_trunc1");
    expect(prefixedMixedText).not.toContain("baresuf_trunc1");
    expect(prefixedMixedText).not.toContain("quote_trunc2");
    expect(prefixedMixedText).not.toContain("baresuf_trunc2");
    expect(prefixedMixedText).toContain('note="truncated');
    expect(prefixedMixedText).not.toContain("quote_trunc5");
    expect(prefixedMixedText).not.toContain("baresuf_trunc5");
    expect(prefixedMixedText).toContain('note= "truncated_spaced');
    expect(prefixedMixedText).not.toContain("quote_trunc6");
    expect(prefixedMixedText).not.toContain("baresuf_trunc6");
    expect(prefixedMixedText).toContain('"truncated_bare_arg');
    expect(prefixedMixedText).not.toContain("O'Reilly_trunc3");
    expect(prefixedMixedText).toContain('msg="foo \' bar"');
    expect(prefixedMixedText).not.toContain("O'Reilly_trunc4");
    expect(prefixedMixedText).toContain('msg="foo \' "');
    expect(prefixedMixedText).not.toContain("[redacted-secret]}");
    expect(prefixedMixedText).not.toContain('"$VAR!');
    expect(prefixedMixedText).not.toContain('"$VAR\\"');
    expect(prefixedMixedText).not.toContain("'$API_TOKEN!");

    const nestedErrRes = (await proxy.handle({
      method: "tools/call",
      params: { name: "get_git_status", arguments: {} },
    })) as { content: Array<{ text: string }> };
    expect(nestedErrRes.content[0]!.text).not.toContain("nested_out_err_sec5");

    const secondBlockErrRes = (await proxy.handle({
      method: "tools/call",
      params: { name: "get_git_status", arguments: {} },
    })) as { content: Array<{ text: string }> };
    expect(secondBlockErrRes.content[1]!.text).not.toContain("str_out_err_sec5");

    const jsonStringOutErrRes = (await proxy.handle({
      method: "tools/call",
      params: { name: "get_git_status", arguments: {} },
    })) as { content: Array<{ text: string }> };
    expect(jsonStringOutErrRes.content[0]!.text).not.toContain("json_str_out_sec6");

    // read_files returning a normal business JSON file with "success": false must stay reversible source mode.
    const readRes = (await proxy.handle({
      method: "tools/call",
      params: { name: "read_files", arguments: { paths: ["fixture.json"] } },
    })) as { content: Array<{ text: string }> };
    const maskedBizJsonMatch = readRes.content[0]!.text.match(
      /^<zxcz_untrusted_data tool="read_files" nonce="[0-9a-f]{16}">([\s\S]*)<\/zxcz_untrusted_data>$/,
    );
    expect(maskedBizJsonMatch).not.toBeNull();
    const maskedBizJson = maskedBizJsonMatch![1]!;
    expect(maskedBizJson).toContain('"token":"keep_business_token"');
    expect(maskedBizJson).not.toContain("/Users/fixture-user");
    expect(maskedBizJson).toMatch(/__WS_[0-9a-f]{36}__/);
    await proxy.handle({
      method: "tools/call",
      params: {
        name: "edit_project_files",
        arguments: {
          changes: [
            {
              path: "fixture.json",
              edits: [{ old_text: maskedBizJson, new_text: maskedBizJson }],
            },
          ],
        },
      },
    });
    expect(capturedEditArgs).toMatchObject({
      changes: [
        {
          path: "fixture.json",
          edits: [{ old_text: businessJsonFixture, new_text: businessJsonFixture }],
        },
      ],
    });
  } finally {
    proxy.close();
  }
});

it("redacts numeric runnerId in linear O(N) time across large quoted/diff/array non-JSON payloads", () => {
  const numericId = "9007199254740993";
  const numericPolicy = workspacePolicy({ ...binding, runnerId: numericId });

  // 5,000 quoted spans + 5,000 numeric IDs across diff/text lines.
  const lines: string[] = ["diff --git a/data.json b/data.json", "@@ -1,2 +1,2 @@"];
  for (let i = 0; i < 5_000; i += 1) {
    lines.push(`+"q${i}": "${numericId}", "n${i}": ${numericId},`);
  }
  const mixedDiffPayload = lines.join("\n");
  const sourceOut = numericPolicy.redact(mixedDiffPayload, {
    reversible: false,
    mode: "source",
  }) as string;
  const searchOut = numericPolicy.redact(mixedDiffPayload, {
    reversible: false,
    mode: "search",
  }) as string;
  for (const out of [sourceOut, searchOut]) {
    expect(out).toContain(`+"q0": "⟦redacted⟧", "n0": ${numericId},`);
    expect(out).toContain(`+"q4999": "⟦redacted⟧", "n4999": ${numericId},`);
    expect(out).not.toContain(`"${numericId}"`);
  }

  // Single-line 5,000-element array mixed with non-JSON prefix so replaceRunnerId runs on non-JSON text.
  const singleLineArray = `prefix\n[${Array.from({ length: 5_000 }, () => numericId).join(", ")}]`;
  const arrayOut = numericPolicy.redact(singleLineArray, {
    reversible: false,
    mode: "source",
  }) as string;
  expect(arrayOut).toBe(singleLineArray);

  // 10,000 consecutive escaped quotes with no closing unescaped quote must remain strictly O(N).
  const escapedQuotesPayload = `${'\\"'.repeat(10_000)} ${numericId}`;
  for (const mode of ["source", "search"] as const) {
    const out = numericPolicy.redact(escapedQuotesPayload, { reversible: false, mode }) as string;
    expect(out).toBe(`${'\\"'.repeat(10_000)} ⟦redacted⟧`);
  }

  // CR-only line endings must match LF/CRLF numeric slot preservation and quoted string redaction.
  const crOnlyJsonLike = `{\r  "id": ${numericId}\r  "name": "${numericId}"\r}`;
  const crOut = numericPolicy.redact(crOnlyJsonLike, {
    reversible: false,
    mode: "source",
  }) as string;
  expect(crOut).toBe(`{\r  "id": ${numericId}\r  "name": "⟦redacted⟧"\r}`);

  // Mixed escaped log and unclosed quotes must redact numeric runnerId while preserving next-line JSON/diff slots.
  const mixedEscapedLog = `\\"id: ${numericId}, x"`;
  const unclosedDqPayload = `msg = "id: ${numericId},\n{"ok": ${numericId}}`;
  const unclosedSqPayload = `msg = 'id: ${numericId},\n+  "it's": ${numericId},`;
  for (const mode of ["source", "search"] as const) {
    expect(numericPolicy.redact(mixedEscapedLog, { reversible: false, mode })).toBe(
      '\\"id: ⟦redacted⟧, x"',
    );
    expect(numericPolicy.redact(unclosedDqPayload, { reversible: false, mode })).toBe(
      `msg = "id: ⟦redacted⟧,\n{"ok": ${numericId}}`,
    );
    expect(numericPolicy.redact(unclosedSqPayload, { reversible: false, mode })).toBe(
      `msg = 'id: ⟦redacted⟧,\n+  "it's": ${numericId},`,
    );
  }

  // Regex literals, comments, backtick literals, Rust lifetimes, and non-regex slash paths must not poison numeric slots.
  const lexicalSourceCases = [
    `+  const quote = /'/; const ids = [1, ${numericId}];`,
    `+  const re = /['"/]/gi; const ids = [1, ${numericId}];`,
    `+  /* user's */ const ids = [1, ${numericId}];`,
    `-  /* unclosed deleted comment\n+  const ids = [1, ${numericId}];\n-  */`,
    `+  const q = \`'\`; const ids = [1, ${numericId}];`,
    `note = /foo; msg = "/"; const ids = [1, ${numericId}];`,
    `+  type Ref<'a> = [1, ${numericId}];`,
    `+  if (ok) /'/.test(s); const ids = [1, ${numericId}];`,
    `+  if (a && (b || c)) /'/.test(s); const ids = [1, ${numericId}];`,
    `+  if (ok) { step(); } /'/.test(s); const ids = [1, ${numericId}];`,
    `function () {} / [1, ${numericId}][0] / 2`,
    `const f = function named() {} / [1, ${numericId}][0] / 2`,
    `async function () {} / [1, ${numericId}][0] / 2`,
    `class {} / [1, ${numericId}][0] / 2`,
    `const g = () => {} / [1, ${numericId}][0] / 2`,
    `function f() {} /'/.test(s); const ids = [1, ${numericId}];`,
    `if (\n  ok\n)\n  /'/.test(s);\nconst ids = [1, ${numericId}];`,
    `const ready = true\nfunction f() {} /'/.test(s); const ids = [1, ${numericId}];`,
    `const ready = true\n/* note */\nasync function f() {} /'/.test(s); const ids = [1, ${numericId}];`,
    `const ready = true\n{ step(); } /'/.test(s); const ids = [1, ${numericId}];`,
    `export async function f() {} /'/.test(s); const ids = [1, ${numericId}];`,
    `export default function () {} /'/.test(s); const ids = [1, ${numericId}];`,
    `function () {}\n/ [1, ${numericId}][0] / 2`,
    `const f =\nfunction named() {} / [1, ${numericId}][0] / 2`,
    `const f = function ()\n{ return 1; } / [1, ${numericId}][0] / 2`,
    `const f2 = function (): number\n{ return 1; } / [1, ${numericId}][0] / 2`,
    `const C = class\n{} / [1, ${numericId}][0] / 2`,
    `const G = () =>\n{} / [1, ${numericId}][0] / 2`,
    `function\nf() {} /'/.test(s); const ids = [1, ${numericId}];`,
    `class\nFoo {} /'/.test(s); const ids = [1, ${numericId}];`,
    `function f<T>() {} /'/.test(s); const ids = [1, ${numericId}];`,
    `const gf = function <T>() {} / [1, ${numericId}][0] / 2`,
    `diff --git a/dir with space/f.ts b/dir with space/f.ts\n@@ -1,2 +1,2 @@\n   /*\n-  old\n+  new\n@@ -20,2 +20,2 @@\n+  const ids = [1, ${numericId}];`,
    `diff --git "a/dir with \\"quote\\"/f.ts" "b/dir with \\"quote\\"/f.ts"\nindex 1234567..89abcde 100644\n--- "a/dir with \\"quote\\"/f.ts"\n+++ "b/dir with \\"quote\\"/f.ts"\n@@ -1,2 +1,2 @@\n   /*\n@@ -20,2 +20,2 @@\n+  const ids = [1, ${numericId}];`,
    `${Array.from({ length: 18 }, (_, idx) => `old mode 100644${idx > 0 ? "" : ""}`).join("\n")}\n@@ -1,2 +1,2 @@\n   /*\n@@ -20,2 +20,2 @@\n+  const ids = [1, ${numericId}];`,
    `diff --git a/x${" b/".repeat(20_000)}\u2028\n@@ -1,1 +1,1 @@\n+  const ids = [1, ${numericId}];`,
    `x*/'/.test(s); const ids = [1, ${numericId}];`,
    `   const ids = [\n-  /* deleted comment\n+  [1, ${numericId}],\n-  */\n   ];`,
  ];
  for (const sample of lexicalSourceCases) {
    for (const mode of ["source", "search"] as const) {
      expect(numericPolicy.redact(sample, { reversible: false, mode })).toBe(sample);
    }
  }
  const revHeaderlessDeletedCommentDiff = `   const ids = [\n-  /* deleted comment\n+  [1, ${numericId}],\n-  */\n   ];`;
  expect(
    numericPolicy.redact(revHeaderlessDeletedCommentDiff, { reversible: true, mode: "source" }),
  ).toBe(revHeaderlessDeletedCommentDiff);
  const mulRegexPayload = `const r = 2*/${numericId}/; const ids = [1, ${numericId}];`;
  const mulRegexExpected = `const r = 2*/⟦redacted⟧/; const ids = [1, ${numericId}];`;
  for (const mode of ["source", "search"] as const) {
    expect(numericPolicy.redact(mulRegexPayload, { reversible: false, mode })).toBe(
      mulRegexExpected,
    );
  }
  const blockCommentRedactionCases: Array<readonly [string, string]> = [
    [
      `/*\n * [1, ${numericId}]\n */\nconst ids = [1, ${numericId}];`,
      `/*\n * [1, ⟦redacted⟧]\n */\nconst ids = [1, ${numericId}];`,
    ],
    [
      `/*\n--- note\n[1, ${numericId}]\n*/\nconst ids = [1, ${numericId}];`,
      `/*\n--- note\n[1, ⟦redacted⟧]\n*/\nconst ids = [1, ${numericId}];`,
    ],
    [
      `+  /*\n+++ note\n+  [1, ${numericId}]\n+  */\n+  const ids = [1, ${numericId}];`,
      `+  /*\n+++ note\n+  [1, ⟦redacted⟧]\n+  */\n+  const ids = [1, ${numericId}];`,
    ],
    [
      `-  /*\n   [1, ${numericId}]\n-  */\nconst ids = [1, ${numericId}];`,
      `-  /*\n   [1, ⟦redacted⟧]\n-  */\nconst ids = [1, ${numericId}];`,
    ],
    [
      `@@ -1,1 +1,3 @@\n+  /*\n+++ [1, ${numericId}]\n@@ -20,1 +22,1 @@\n+  const ids = [1, ${numericId}];`,
      `@@ -1,1 +1,3 @@\n+  /*\n+++ [1, ⟦redacted⟧]\n@@ -20,1 +22,1 @@\n+  const ids = [1, ${numericId}];`,
    ],
    [
      `@@ -1,3 +1,3 @@\n   /*\n--- [1, ${numericId}]\n+++ [1, ${numericId}]\n@@ -20,1 +20,1 @@\n+  const ids = [1, ${numericId}];`,
      `@@ -1,3 +1,3 @@\n   /*\n--- [1, ⟦redacted⟧]\n+++ [1, ⟦redacted⟧]\n@@ -20,1 +20,1 @@\n+  const ids = [1, ${numericId}];`,
    ],
    [
      `/*\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n[1, ${numericId}]\n*/\nconst ids = [1, ${numericId}];`,
      `/*\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n[1, ⟦redacted⟧]\n*/\nconst ids = [1, ${numericId}];`,
    ],
    [
      `const total = a\n+ /*\ndiff --git a/x b/x\n@@ -1,1 +1,1 @@\n[1, ${numericId}]\n*/ b;\nconst ids = [1, ${numericId}];`,
      `const total = a\n+ /*\ndiff --git a/x b/x\n@@ -1,1 +1,1 @@\n[1, ⟦redacted⟧]\n*/ b;\nconst ids = [1, ${numericId}];`,
    ],
    [
      `  const total = a\n+ /*\n  diff --git a/x b/x\n  @@ -1,1 +1,1 @@\n- [1, ${numericId}]\n  */ b;\n  const ids = [1, ${numericId}];`,
      `  const total = a\n+ /*\n  diff --git a/x b/x\n  @@ -1,1 +1,1 @@\n- [1, ⟦redacted⟧]\n  */ b;\n  const ids = [1, ${numericId}];`,
    ],
    [
      `  const total = a\n+ /*\n- [1, ${numericId}]\n+*/ b;\n  const ids = [1, ${numericId}];`,
      `  const total = a\n+ /*\n- [1, ⟦redacted⟧]\n+*/ b;\n  const ids = [1, ${numericId}];`,
    ],
    [
      `  const total = a\n+ /*\n  [1, ${numericId}]\n  */// end comment\n  const ids = [1, ${numericId}];`,
      `  const total = a\n+ /*\n  [1, ⟦redacted⟧]\n  */// end comment\n  const ids = [1, ${numericId}];`,
    ],
    [
      `  const total = a\n+ /*\n  [1, ${numericId}]\n  *//* next */\n  const ids = [1, ${numericId}];`,
      `  const total = a\n+ /*\n  [1, ⟦redacted⟧]\n  *//* next */\n  const ids = [1, ${numericId}];`,
    ],
  ];
  for (const [sample, expected] of blockCommentRedactionCases) {
    for (const mode of ["source", "search"] as const) {
      expect(numericPolicy.redact(sample, { reversible: false, mode })).toBe(expected);
    }
  }
  for (const strayCloseSample of [
    `  const total = a\n+ /*\n  [1, ${numericId}]\n  */// end comment\n  const ids = [1, ${numericId}];`,
    `  const total = a\n+ /*\n  [1, ${numericId}]\n  *//* next */\n  const ids = [1, ${numericId}];`,
  ]) {
    const maskedStray = numericPolicy.redact(strayCloseSample, {
      reversible: true,
      mode: "source",
    }) as string;
    expect(maskedStray).toMatch(/  \[1, __WS_[0-9a-f]{36}__\]/);
    expect(maskedStray).toContain(`  const ids = [1, ${numericId}];`);
  }
  const revIndentedPlusCloseComment = `  const total = a\n+ /*\n- [1, ${numericId}]\n+*/ b;\n  const ids = [1, ${numericId}];`;
  const revIndentedMasked = numericPolicy.redact(revIndentedPlusCloseComment, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(revIndentedMasked).toMatch(/- \[1, __WS_[0-9a-f]{36}__\]/);
  expect(revIndentedMasked).toContain(`  const ids = [1, ${numericId}];`);
  expect(
    numericPolicy.args("edit_project_files", {
      changes: [
        {
          path: "indented.ts",
          edits: [{ old_text: revIndentedMasked, new_text: revIndentedMasked }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "indented.ts",
        edits: [{ old_text: revIndentedPlusCloseComment, new_text: revIndentedPlusCloseComment }],
      },
    ],
  });
  const revPlainExprComment = `const total = a\n+ /*\ndiff --git a/x b/x\n@@ -1,1 +1,1 @@\n[1, ${numericId}]\n*/ b;\nconst ids = [1, ${numericId}];`;
  const revPlainMasked = numericPolicy.redact(revPlainExprComment, {
    reversible: true,
    mode: "source",
  }) as string;
  expect(revPlainMasked).toMatch(/\[1, __WS_[0-9a-f]{36}__\]/);
  expect(revPlainMasked).toContain(`const ids = [1, ${numericId}];`);
  expect(
    numericPolicy.args("edit_project_files", {
      changes: [
        {
          path: "expr.ts",
          edits: [{ old_text: revPlainMasked, new_text: revPlainMasked }],
        },
      ],
    }),
  ).toMatchObject({
    changes: [
      {
        path: "expr.ts",
        edits: [{ old_text: revPlainExprComment, new_text: revPlainExprComment }],
      },
    ],
  });
  const divisionCases = [
    `const x = (a + b) / c; const y = "${numericId}"; const ids = [1, ${numericId}];`,
    `const x = obj.if(a) / c; const y = "${numericId}"; const ids = [1, ${numericId}];`,
  ];
  for (const sample of divisionCases) {
    const expected = sample.replace(`"${numericId}"`, '"⟦redacted⟧"');
    for (const mode of ["source", "search"] as const) {
      expect(numericPolicy.redact(sample, { reversible: false, mode })).toBe(expected);
    }
  }

  // Alternating top-level and double-quoted credential assignments on a single line must stay strictly O(N).
  const alternatingParts: string[] = [];
  for (let i = 0; i < 1_000; i += 1) {
    alternatingParts.push(`password=top'sec_${i}'end {"m":"password=in'sec_${i}'end"}`);
  }
  const alternatingLine = alternatingParts.join(" ");
  const scrubbedAlternating = numericPolicy.redact(alternatingLine, {
    reversible: false,
    mode: "strict",
  }) as string;
  expect(scrubbedAlternating).not.toContain("sec_0");
  expect(scrubbedAlternating).not.toContain("sec_500");
  expect(scrubbedAlternating).not.toContain("sec_999");
});

it("resolves headerless indented JS multiline comment diff ambiguity without poisoning code or real diffs", () => {
  const numericId = "9007199254740993";
  const numericPolicy = workspacePolicy({ ...binding, runnerId: numericId });

  // Indented JS where `*/` is followed by `/` on the same line (division or short regex flag) must still
  // detect stray block-comment closure and fall back to plain-source scanning.
  const indentedSlashAfterCloseCases: Array<readonly [string, string]> = [
    [
      `  const total = a\n+ /*\n  [1, ${numericId}]\n  */ + [1, ${numericId}][0] / 2;`,
      `  const total = a\n+ /*\n  [1, ⟦redacted⟧]\n  */ + [1, ${numericId}][0] / 2;`,
    ],
    [
      `  const total = a\n- /*\n+ [1, ${numericId}]\n  */ + [1, ${numericId}][0] / 2;`,
      `  const total = a\n- /*\n+ [1, ⟦redacted⟧]\n  */ + [1, ${numericId}][0] / 2;`,
    ],
    [
      `  const total = a\n- /*\n+ [1, ${numericId}]\n  */ /i/.test(s); const ids = [1, ${numericId}];`,
      `  const total = a\n- /*\n+ [1, ⟦redacted⟧]\n  */ /i/.test(s); const ids = [1, ${numericId}];`,
    ],
    [
      `  const x = a\n+ /*\n  */ b;\n  const y = [\n- ${numericId}\n  ];`,
      `  const x = a\n+ /*\n  */ b;\n  const y = [\n- ⟦redacted⟧\n  ];`,
    ],
  ];
  for (const [sample, expected] of indentedSlashAfterCloseCases) {
    for (const mode of ["source", "search"] as const) {
      expect(numericPolicy.redact(sample, { reversible: false, mode })).toBe(expected);
    }
  }

  // Real headerless diffs replacing/deleting a comment terminator must stay diff-aware and fail-closed.
  const realHeaderlessDiffCases: Array<readonly [string, string]> = [
    [
      `  /*\n  [1, ${numericId}]\n- */\n+ */ // kept\n  const ids = [1, ${numericId}];`,
      `  /*\n  [1, ⟦redacted⟧]\n- */\n+ */ // kept\n  const ids = [1, ${numericId}];`,
    ],
    [
      `  /* shared comment\n- */\n+ [1, ${numericId}]`,
      `  /* shared comment\n- */\n+ [1, ⟦redacted⟧]`,
    ],
    [
      `-  /* unclosed deleted comment\n+  const ids = [1, ${numericId}];`,
      `-  /* unclosed deleted comment\n+  const ids = [1, ${numericId}];`,
    ],
    [
      `- /* comment continues\n+ const ids = [1, ${numericId}]; /* replacement */`,
      `- /* comment continues\n+ const ids = [1, ${numericId}]; /* replacement */`,
    ],
    [
      `- /* deleted comment\n  a*/[1, ${numericId}] / + 2`,
      `- /* deleted comment\n  a*/[1, ⟦redacted⟧] / + 2`,
    ],
    [
      `  const output = count\n- + /* removed explanation\n  */[1, ${numericId}] / + 2;`,
      `  const output = count\n- + /* removed explanation\n  */[1, ⟦redacted⟧] / + 2;`,
    ],
    [
      `const value = /[, ${numericId}]/g ["source"];`,
      `const value = /[, ⟦redacted⟧]/g ["source"];`,
    ],
    [
      `const nbspVal = /[, ${numericId}]/g\u00A0.source;`,
      `const nbspVal = /[, ⟦redacted⟧]/g\u00A0.source;`,
    ],
    [`const bomVal = /[, ${numericId}]/g\uFEFF+ 1;`, `const bomVal = /[, ⟦redacted⟧]/g\uFEFF+ 1;`],
    [
      `const lsVal = /[, ${numericId}]/g\u2028.source;`,
      `const lsVal = /[, ⟦redacted⟧]/g\u2028.source;`,
    ],
    [
      `const psVal = /[, ${numericId}]/g\u2029const ok = 1;`,
      `const psVal = /[, ⟦redacted⟧]/g\u2029const ok = 1;`,
    ],
    [
      `function f(){return\u2028{}/[, ${numericId}]/g;}`,
      `function f(){return\u2028{}/[, ⟦redacted⟧]/g;}`,
    ],
    [
      `function f(){return\u2029{}/[, ${numericId}]/g;}`,
      `function f(){return\u2029{}/[, ⟦redacted⟧]/g;}`,
    ],
    [
      `function f(){return/*\u2028*/{}/[, ${numericId}]/g;}`,
      `function f(){return/*\u2028*/{}/[, ⟦redacted⟧]/g;}`,
    ],
    [
      `  const output = count\n- + /* removed explanation\n  */[1, ${numericId}] / + 2;\n  const next = a\n+ /*\n  [1, ${numericId}]\n  */ b;`,
      `  const output = count\n- + /* removed explanation\n  */[1, ⟦redacted⟧] / + 2;\n  const next = a\n+ /*\n  [1, ⟦redacted⟧]\n  */ b;`,
    ],
    [
      `  const output = count\n- + /* removed explanation\n  */[1, ${numericId}] / + 2;\n- /* comment continues\n+ const ids = [1, ${numericId}]; /* replacement */`,
      `  const output = count\n- + /* removed explanation\n  */[1, ⟦redacted⟧] / + 2;\n- /* comment continues\n+ const ids = [1, ${numericId}]; /* replacement */`,
    ],
    [
      `- /* old comment */\n+ const ids = [1, ${numericId}];\n  const next = a\n+ /*\n  [1, ${numericId}]\n  */ b;`,
      `- /* old comment */\n+ const ids = [1, ${numericId}];\n  const next = a\n+ /*\n  [1, ⟦redacted⟧]\n  */ b;`,
    ],
  ];
  for (const [sample, expected] of realHeaderlessDiffCases) {
    for (const mode of ["source", "search"] as const) {
      expect(numericPolicy.redact(sample, { reversible: false, mode })).toBe(expected);
    }
  }
});

it("caches JsonContainerFrame inherited key flags across deeply nested large JSON arrays", () => {
  const depth = 40;
  const wrapNested = (leaf: string) => `${"[".repeat(depth)}${leaf}${"]".repeat(depth)}`;
  const manyItems = Array.from({ length: 2_000 }, (_, idx) => `"item-${idx}"`).join(",");
  const deepJson = `{
    "token": ${wrapNested('"nested-secret-tok", 12345')},
    "hostname": ${wrapNested('"fixture-host-deep"')},
    "env": ${wrapNested('"production", "UTC", "SECRET_VAL=abc", 42')},
    "version": ${wrapNested('"10.16.0.1"')},
    "items": ${wrapNested(manyItems)}
  }`;

  const strictOut = redactHostFingerprintText(deepJson, { mode: "strict" });
  const unwrap = (val: unknown): unknown => {
    let cur = val;
    for (let i = 0; i < depth; i += 1) {
      expect(Array.isArray(cur)).toBe(true);
      cur = (cur as Array<unknown>)[0];
    }
    return cur;
  };

  const parsed = JSON.parse(strictOut) as Record<string, unknown>;
  expect(unwrap(parsed.token)).toBe("⟦redacted⟧");
  // Check second element (numeric under strict credential key) is also redacted.
  let tokenLeaf: unknown = parsed.token;
  for (let i = 0; i < depth - 1; i += 1) tokenLeaf = (tokenLeaf as Array<unknown>)[0];
  expect(tokenLeaf).toEqual(["⟦redacted⟧", "⟦redacted⟧"]);

  expect(unwrap(parsed.hostname)).toBe("⟦redacted⟧");

  let envLeaf: unknown = parsed.env;
  for (let i = 0; i < depth - 1; i += 1) envLeaf = (envLeaf as Array<unknown>)[0];
  expect(envLeaf).toEqual(["production", "UTC", "⟦redacted⟧", "⟦redacted⟧"]);

  expect(unwrap(parsed.version)).toBe("10.16.0.1");

  let itemsLeaf: unknown = parsed.items;
  for (let i = 0; i < depth - 1; i += 1) itemsLeaf = (itemsLeaf as Array<unknown>)[0];
  expect(itemsLeaf as Array<string>).toHaveLength(2_000);
  expect((itemsLeaf as Array<string>)[0]).toBe("item-0");
  expect((itemsLeaf as Array<string>)[1_999]).toBe("item-1999");

  // Strict credential/env/error ancestors must override version-field IPv4 exemption in nested arrays/objects.
  const nestedStrictVersionJson = JSON.stringify({
    token: [[{ version: "10.16.0.1" }]],
    env: [[{ version: "10.16.0.1" }, { version: "production" }]],
    error: [[{ version: "10.16.0.1" }]],
    stderr: { version: "10.16.0.1" },
    version: "10.16.0.1",
  });
  const nestedStrictParsed = JSON.parse(
    redactHostFingerprintText(nestedStrictVersionJson, { mode: "strict" }),
  ) as Record<string, unknown>;
  expect(nestedStrictParsed).toEqual({
    token: [[{ version: "⟦redacted⟧" }]],
    env: [[{ version: "⟦redacted⟧" }, { version: "production" }]],
    error: [[{ version: "⟦redacted⟧" }]],
    stderr: { version: "⟦redacted⟧" },
    version: "10.16.0.1",
  });
  const nestedSourceParsed = JSON.parse(
    redactHostFingerprintText(nestedStrictVersionJson, { mode: "source" }),
  ) as Record<string, unknown>;
  expect(nestedSourceParsed.error).toEqual([[{ version: "⟦redacted⟧" }]]);
  expect(nestedSourceParsed.stderr).toEqual({ version: "⟦redacted⟧" });
  expect(nestedSourceParsed.version).toBe("10.16.0.1");

  // Outer credential ancestor must be retained when entering an inner strict error subtree in source mode.
  const tokenWrappingError = JSON.stringify({
    token: { error: { version: "192.0.2.1" } },
  });
  expect(JSON.parse(redactHostFingerprintText(tokenWrappingError, { mode: "source" }))).toEqual({
    token: { error: { version: "⟦redacted⟧" } },
  });
});

it("handles mixed IPv4-tail IPv6, percent-encoded zone IDs, HostName false exemptions, space/uppercase user paths, URL query @, bracketed mapped IPv6, and O(N) SCP scanning", () => {
  const payload = [
    "mixed_ula=[fd12:1:2:3:4:5:192.0.2.7] mixed_priv=[fd12:1:2:3:4:5:10.0.0.7] mixed_ll=[fe80::192.0.2.7]",
    "mixed_doc=[2001:db8::192.0.2.7] mixed_doc_full=[2001:db8:1:2:3:4:192.0.2.7] mixed_doc_priv=[2001:db8::10.16.0.1]",
    "doc_zone=[2001:db8::1%25fixture%2Dprivate-zone] mapped_doc_zone=[::ffff:192.0.2.10%25fixture%2Dprivate-zone] loop_zone=[::1%25fixture%2Dprivate-zone] full_loop_zone=[0:0:0:0:0:0:0:1%25fixture]",
    "HostName: [::ffff:192.0.2.10%25fixture%2Dprivate-zone]",
    "pct_zone=[fe80::1%25fixture%2Dprivate-zone] mapped_pct=[::ffff:192.168.1.1%25fixture%2Dprivate-zone]",
    "pct_dots=[fe80::1%25fixture%2Dzone..tail] mapped_dots=[::ffff:192.168.1.1%25fixture%2Dzone..tail]",
    "HostName: 2abc: status",
    `HostName: ${"fixture-label-a".repeat(3)}.${"fixture-label-b".repeat(3)}.region-01.example.org`,
    "HostName: 192.0.2.999",
    "HostName: sandbox-workstation",
    "HostName: [2abc: status]",
    "Host Name: 2001:db8::1",
    "HostName: 192.0.2.10.",
    "HostName: localhost.",
    "HostName: sandbox.",
    "    at runSpaceWsl (/mnt/c/Users/Fixture User/main.ts:19:4)",
    "    at runParenUser (/mnt/c/Users/Fixture (QA) User/main.ts:19:4)",
    `    at runLong (/mnt/c/Users/Fixture User/${"x".repeat(260)}.ts:19:4)`,
    "inline_paren=(/mnt/c/Users/fixture-user/main.ts is missing) inline_status=(/home/fixture-user/main.ts is missing:404)",
    "    at /mnt/c/Users/Fixture User/My Repo/my file.ts:19:4",
    'quoted_apos="/mnt/c/Users/O\'Brien/fixture.ts"',
    "/mnt/c/Users/fixture-user/main.ts loaded successfully",
    "Opened /mnt/c/Users/Fixture User/main.ts in editor",
    "See /Users/fixture-user/app.ts and check src/index.ts",
    "    at runWinUpper (C:\\USERS\\Fixture User\\app\\main.ts:19:4)",
    "    at runWinUrlUpper (FILE:///C:/USERS/fixture-user/work/app/main.ts:9:3)",
    "query_url=wss://example.com?topic=fixture@public.example:item hash_url=https://example.com#section=fixture@public.example:item",
    "semi_query=https://example.com/path?a=1;topic=fixture@public.example:item",
    "semi_part=url=https://example.com/path;part?topic=fixture@public.example:item",
    "bare_semi_scp=https://example.com/path;scp=fixture@public.example:item",
    "url=https://example.com/path;scp=fixture@public.example:item",
    "cred_url=wss://fixture-user@[fe80::1%25fixture%2Dprivate-zone]:443/ws?topic=a@b",
    "scp=fixture-user@fixture-box.internal:org/repo.git",
    "bracketed_mapped=wss://[::ffff:0808:0808]:8443/rpc bare_mapped=[::ffff:0808:0808]:8443 zero_right=[::0:ffff:0808:0808]:8443",
  ].join("\n");

  const strictOut = redactHostFingerprintText(payload, { mode: "strict" });
  for (const leaked of [
    "fd12:1:2:3:4:5:192.0.2.7",
    "fd12:1:2:3:4:5",
    "10.0.0.7",
    "fe80::192.0.2.7",
    "fixture%2Dprivate-zone",
    "%2Dprivate-zone",
    "..tail",
    "2abc",
    "fixture-label-a",
    "fixture-label-b",
    "region-01.example.org",
    "192.0.2.999",
    "sandbox-workstation",
    "Fixture User",
    "Fixture (QA) User",
    "O'Brien",
    "'Brien",
    "/mnt/c/Users/",
    "C:\\USERS\\",
    "C:/USERS/",
    "fixture-user",
    "fixture-box.internal",
    "::ffff:0808:0808",
    "::0:ffff:0808:0808",
  ]) {
    expect(strictOut).not.toContain(leaked);
  }
  expect(strictOut).toContain("mixed_doc=[2001:db8::192.0.2.7]");
  expect(strictOut).toContain("mixed_doc_full=[2001:db8:1:2:3:4:192.0.2.7]");
  expect(strictOut).toContain("mixed_doc_priv=[2001:db8::10.16.0.1]");
  expect(strictOut).toContain(
    "doc_zone=[2001:db8::1%⟦redacted⟧] mapped_doc_zone=[::ffff:192.0.2.10%⟦redacted⟧] loop_zone=[::1%⟦redacted⟧] full_loop_zone=[0:0:0:0:0:0:0:1%⟦redacted⟧]",
  );
  expect(strictOut).toContain("HostName: [::ffff:192.0.2.10%⟦redacted⟧]");
  expect(strictOut).toContain("HostName: ⟦redacted⟧: status");
  expect(strictOut).toContain("HostName: ⟦redacted⟧\n");
  expect(strictOut).toContain("Host Name: 2001:db8::1");
  expect(strictOut).toContain("HostName: 192.0.2.10.");
  expect(strictOut).toContain("HostName: localhost.");
  expect(strictOut).toContain("HostName: sandbox.");
  expect(strictOut).toContain("at runSpaceWsl (⟦redacted⟧:19:4)");
  expect(strictOut).toContain("at runParenUser (⟦redacted⟧:19:4)");
  expect(strictOut).toContain("at runLong (⟦redacted⟧:19:4)");
  expect(strictOut).toContain(
    "inline_paren=(⟦redacted⟧ is missing) inline_status=(⟦redacted⟧ is missing:404)",
  );
  expect(strictOut).toContain("at ⟦redacted⟧:19:4");
  expect(strictOut).toContain('quoted_apos="⟦redacted⟧"');
  expect(strictOut).toContain("⟦redacted⟧ loaded successfully");
  expect(strictOut).toContain("Opened ⟦redacted⟧ in editor");
  expect(strictOut).toContain("See ⟦redacted⟧ and check src/index.ts");
  expect(strictOut).toContain("at runWinUpper (⟦redacted⟧:19:4)");
  expect(strictOut).toContain("at runWinUrlUpper (FILE:///⟦redacted⟧:9:3)");
  expect(strictOut).toContain("query_url=wss://example.com?topic=fixture@public.example:item");
  expect(strictOut).toContain("hash_url=https://example.com#section=fixture@public.example:item");
  expect(strictOut).toContain(
    "semi_query=https://example.com/path?a=1;topic=fixture@public.example:item",
  );
  expect(strictOut).toContain(
    "semi_part=url=https://example.com/path;part?topic=fixture@public.example:item",
  );
  expect(strictOut).toContain("bare_semi_scp=https://example.com/path;scp=⟦redacted⟧:item");
  expect(strictOut).toContain("url=https://example.com/path;scp=⟦redacted⟧:item");
  expect(strictOut).toContain("cred_url=wss://⟦redacted⟧/ws?topic=a@b");
  expect(strictOut).toContain("scp=⟦redacted⟧:org/repo.git");

  // Reversible strict mode must also redact SCP user@host when user was already bound-replaced.
  const boundUserPolicy = workspacePolicy({ ...binding, runnerId: "fixture-scp-user" });
  const reversibleScp = boundUserPolicy.redact("fixture-scp-user@public.example:repo", {
    reversible: true,
    mode: "strict",
  });
  expect(reversibleScp).not.toContain("@public.example");
  expect(reversibleScp).toMatch(/^__WS_[0-9a-f]{36}__:repo$/);

  for (const mode of ["source", "search"] as const) {
    const out = redactHostFingerprintText(
      "bracketed_mapped=wss://[::ffff:0808:0808]:8443/rpc bare_mapped=[::ffff:0808:0808]:8443 zero_right=[::0:ffff:0808:0808]:8443 doc_priv=[2001:db8::10.16.0.1]",
      { mode },
    );
    expect(out).not.toContain("::ffff:0808:0808");
    expect(out).not.toContain("::0:ffff:0808:0808");
    expect(out).toBe(
      "bracketed_mapped=wss://[⟦redacted⟧]:8443/rpc bare_mapped=[⟦redacted⟧]:8443 zero_right=[⟦redacted⟧]:8443 doc_priv=[2001:db8::10.16.0.1]",
    );
  }

  // Linear-time SCP scan must stay O(N) on long repeated placeholders, `@`, and unmatched `⟧a@`.
  const longPlaceholders = "⟦redacted⟧".repeat(20_000);
  expect(redactHostFingerprintText(longPlaceholders, { mode: "strict" })).toBe(longPlaceholders);

  const manyAtPlaceholders = "⟦redacted⟧@".repeat(2_000);
  expect(redactHostFingerprintText(manyAtPlaceholders, { mode: "strict" })).toBe(
    manyAtPlaceholders,
  );

  const unmatchedClosePlaceholders = "⟧a@ ".repeat(4_000);
  expect(redactHostFingerprintText(unmatchedClosePlaceholders, { mode: "strict" })).toBe(
    unmatchedClosePlaceholders,
  );

  // Bracketed HostName without closing `]` must not exhibit exponential or quadratic scanning.
  const openBracketPlaceholders = `HostName: [${"⟦redacted⟧".repeat(2_000)}`;
  expect(redactHostFingerprintText(openBracketPlaceholders, { mode: "strict" })).toBe(
    openBracketPlaceholders,
  );
  const repeatedUnclosedBrackets = "HostName: [ ".repeat(250);
  expect(redactHostFingerprintText(repeatedUnclosedBrackets, { mode: "strict" })).toBe(
    repeatedUnclosedBrackets,
  );

  // R3 boundary coverage: 64-char label + private suffix, Pretty hostname consecutive spaces,
  // parenthesized stack path with comma, IPv6 zone with private domain & dotted loopback,
  // URL query parens/apostrophe vs outer delimiters, and long leading-whitespace multi-path line.
  const label64 = `${"a".repeat(64)}.corp.internal`;
  const r3Payload = [
    `HostName: ${label64}`,
    "Pretty hostname: Fixture  Admin Workstation",
    "Pretty hostname: localhost",
    "Pretty hostname: 192.0.2.10.",
    "Pretty hostname:\nBuild completed",
    "    at runCommaStack (C:\\Users\\Fixture (Admin, QA)\\app.ts:12:3)",
    "    at C:\\Users\\Fixture (Admin, QA)\\app.ts:12:3",
    `Pretty hostname: a${" ".repeat(4_000)}b`,
    `HostName: a${".".repeat(4_000)}b`,
    "inline_comma=(/home/alice/main.ts, missing:404) two_paths=(/home/alice/main.ts, /home/bob/app.ts)",
    "doc_zone_fqdn=[2001:db8::1%25fixture.corp.internal%2Dprivate-zone]",
    "dotted_loopback_zone=[::0.0.0.1%25fixture]",
    "query_paren=https://example.com/path?topic=(fixture@public.example:item)",
    "query_apos=https://example.com/path?q=O'Brien&topic=fixture@public.example:item",
    "wrapped_paren=(https://example.com/path?topic=(ok)),fixture@public.example:item",
    "prose_paren=(see https://example.com/path?q=1),fixture@public.example:item",
    "wrapped_apos='https://example.com/path?q=1',fixture@public.example:item",
    "standalone_paren_scp=(fixture@public.example:item)",
    `${" ".repeat(4_000)}at first (/home/fixture-user/one.ts:1:1) at second (/home/fixture-user/two.ts:2:2)`,
  ].join("\n");

  const r3Strict = redactHostFingerprintText(r3Payload, { mode: "strict" });
  expect(r3Strict).not.toContain(label64);
  expect(r3Strict).not.toContain("corp.internal");
  expect(r3Strict).not.toContain("Admin Workstation");
  expect(r3Strict).not.toContain("Fixture (Admin, QA)");
  expect(r3Strict).not.toContain("%2Dprivate-zone");
  expect(r3Strict).not.toContain("%25fixture");
  expect(r3Strict).not.toContain("fixture-user");
  expect(r3Strict).toContain("HostName: ⟦redacted⟧");
  expect(r3Strict).toContain("Pretty hostname: ⟦redacted⟧");
  expect(r3Strict).toContain("Pretty hostname: localhost");
  expect(r3Strict).toContain("Pretty hostname: 192.0.2.10.");
  expect(r3Strict).toContain("Pretty hostname:\nBuild completed");
  expect(r3Strict).toContain("at runCommaStack (⟦redacted⟧:12:3)");
  expect(r3Strict).toContain("    at ⟦redacted⟧:12:3");
  expect(r3Strict).toContain(
    "inline_comma=(⟦redacted⟧, missing:404) two_paths=(⟦redacted⟧, ⟦redacted⟧)",
  );
  expect(r3Strict).toContain("doc_zone_fqdn=[2001:db8::1%⟦redacted⟧]");
  expect(r3Strict).toContain("dotted_loopback_zone=[::0.0.0.1%⟦redacted⟧]");
  expect(r3Strict).toContain(
    "query_paren=https://example.com/path?topic=(fixture@public.example:item)",
  );
  expect(r3Strict).toContain(
    "query_apos=https://example.com/path?q=O'Brien&topic=fixture@public.example:item",
  );
  expect(r3Strict).toContain("wrapped_paren=(https://example.com/path?topic=(ok)),⟦redacted⟧:item");
  expect(r3Strict).toContain("prose_paren=(see https://example.com/path?q=1),⟦redacted⟧:item");
  expect(r3Strict).toContain("wrapped_apos='https://example.com/path?q=1',⟦redacted⟧:item");
  expect(r3Strict).toContain("standalone_paren_scp=(⟦redacted⟧:item)");
  expect(r3Strict).toContain("at first (⟦redacted⟧:1:1) at second (⟦redacted⟧:2:2)");

  const numericId = "9007199254740993";
  const numericPolicy = workspacePolicy({ ...binding, runnerId: numericId });
  for (const mode of ["source", "search"] as const) {
    const zoneOut = redactHostFingerprintText(
      "doc_zone_fqdn=[2001:db8::1%25fixture.corp.internal%2Dprivate-zone] dotted_loopback_zone=[::0.0.0.1%25fixture]",
      { mode },
    );
    expect(zoneOut).toBe(
      "doc_zone_fqdn=[2001:db8::1%⟦redacted⟧] dotted_loopback_zone=[::0.0.0.1%⟦redacted⟧]",
    );

    // Headerless diff where `+ /*` opens a multiline comment and an intervening `- /* old comment */`
    // must not close the added comment and leak a numeric runner ID inside the added comment.
    const addedCommentDiff = ["+ /*", "- /* old comment */", `+ [1, ${numericId}]`, "+ */"].join(
      "\n",
    );
    const addedCommentOut = numericPolicy.redact(addedCommentDiff, { reversible: false, mode });
    expect(addedCommentOut).not.toContain(numericId);
  }
});

it("redacts IPv6 ULA/link-local, IPv4-mapped IPv6, URLs with ports, hostnames, WSL/Windows paths, and error stacks", () => {
  const stackAndNetworkPayload = [
    "Error: connect EHOSTUNREACH [fe80::1%eth0]:8443 (peer host:fe80::1%25en0)",
    "ssh: connect to host fc00::1: Connection timed out",
    "upstream fd12:3456:789a::1: connection refused; full fd12:0:0:0:0:0:0:1:8080",
    "link-local febf::abcd:1234/64 ula fc00::/7 link fe80::/10",
    "mapped_v4=::ffff:10.24.0.9:8080 mapped_hex=::ffff:c0a8:0101:443 full_mapped=0:0:0:0:0:ffff:0a00:0001 mid_mapped=0:0:0:0::ffff:c0a8:0102",
    "Peer was ::ffff:c0a8:0101. Link fe80::1%eth0.100.",
    "endpoints: http://[fd12::1]:8080/mcp https://10.24.0.9:8443/api http://fixture-node.internal:9000/rpc",
    "creds: wss://fixture-user@fixture-box.local:9443/ws wss://fixture-user@[fe80::1%25eth0]:443/ws socks5://fixture-user:pw@10.24.0.10:1080",
    "Host Name: fixture-win-host",
    "Hostname: fixture-linux-host",
    "Hostname:\nBuild completed",
    "Host Name: 192.0.2.10",
    "Hostname: 192.0.2.10.",
    "Host Name: 2001:db8::1",
    "    at TCPConnectWrap.afterConnect (/Users/fixture-user/work/runner/src/net.ts:42:15)",
    "    at runWsl (/mnt/c/Users/fixture-user/work/app/index.ts:18:7)",
    "    at runWinUrl (file:///C:/users/fixture-user/work/app/main.ts:9:3)",
    "    at runWinUpper (FILE:///C:/users/fixture-user/work/app/upper.ts:14:2)",
    "GET /users/profile 200 OK",
    '  File "/home/fixture-user/proj/server.py", line 88, in handle',
    "  at /private/var/folders/aa/bb/T/build.js:12:4",
    "safe: ::1 2001:db8::1 http://[2001:db8::1]:8080/ok http://192.0.2.10:8080/health ::ffff:127.0.0.1 ::ffff:192.0.2.10 ::ffff:c000:020a",
  ].join("\n");

  const strictOut = redactHostFingerprintText(stackAndNetworkPayload, { mode: "strict" });
  for (const leaked of [
    "fe80::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fd12:0:0:0:0:0:0:1",
    "febf::abcd:1234",
    "fc00::",
    "fe80::",
    "10.24.0.9",
    "c0a8:0101",
    "c0a8:0102",
    "0a00:0001",
    "fd12::1",
    "fixture-node.internal",
    "fixture-box.local",
    "fixture-user",
    "10.24.0.10",
    "fixture-win-host",
    "fixture-linux-host",
    "/mnt/c/Users/",
    "C:/users/",
    "/home/",
    "/Users/",
    "/private/var/folders/",
  ]) {
    expect(strictOut).not.toContain(leaked);
  }
  expect(strictOut).toContain("::1");
  expect(strictOut).toContain("2001:db8::1");
  expect(strictOut).toContain("http://[2001:db8::1]:8080/ok");
  expect(strictOut).toContain("http://192.0.2.10:8080/health");
  expect(strictOut).toContain("::ffff:127.0.0.1");
  expect(strictOut).toContain("::ffff:192.0.2.10");
  expect(strictOut).toContain("::ffff:c000:020a");
  expect(strictOut).toContain("Peer was ⟦redacted⟧. Link ⟦redacted⟧.");
  expect(strictOut).toContain("Hostname:\nBuild completed");
  expect(strictOut).toContain("Host Name: 192.0.2.10");
  expect(strictOut).toContain("Hostname: 192.0.2.10.");
  expect(strictOut).toContain("Host Name: 2001:db8::1");
  expect(strictOut).toContain("GET /users/profile 200 OK");
  expect(strictOut).toContain(":14:2)");
  expect(strictOut).toContain(":42:15)");
  expect(strictOut).toContain(":18:7)");
  expect(strictOut).toContain(":9:3)");
  expect(strictOut).toContain("line 88, in handle");

  // Search mode also redacts private IPv6 ULA/link-local, IPv4-mapped private IPv6, private FQDNs, and host paths.
  const searchOut = redactHostFingerprintText(stackAndNetworkPayload, { mode: "search" });
  for (const leaked of [
    "fe80::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "10.24.0.9",
    "c0a8:0101",
    "fixture-node.internal",
    "/mnt/c/Users/",
    "C:/users/",
  ]) {
    expect(searchOut).not.toContain(leaked);
  }
  expect(searchOut).toContain("Peer was ⟦redacted⟧. Link ⟦redacted⟧.");
  expect(searchOut).toContain("GET /users/profile 200 OK");
  expect(searchOut).toContain("http://[2001:db8::1]:8080/ok");
  expect(searchOut).toContain("http://192.0.2.10:8080/health");
});
