// @effect-diagnostics nodeBuiltinImport:off - local mock upstream server for MCP proxy integration test.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RemoteWorkspaceCapabilities,
  RunAttemptId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpClient, HttpClientResponse, HttpServerRequest } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { afterAll, beforeAll, describe, expect } from "vite-plus/test";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { RedactingWebCodexMcpProxy, make as makeProxy } from "./RedactingWebCodexMcpProxy.ts";
import { RemoteWorkspace, RemoteWorkspaceError } from "./RemoteWorkspace.ts";
import { IDENTITY_PROBE_ID, REDACTION_PLACEHOLDER_NONCE } from "./WebCodexIdentityDictionary.ts";

const p = (kind: string, n: number) => `[redacted-${kind}-${n}-${REDACTION_PLACEHOLDER_NONCE}]`;
import { redactMcpResponsePayload, redactWebCodexText } from "./WebCodexRedaction.ts";

const TEST_PAT = "wc_pat_test_secret_token_99887766";
const BOUND_PROJECT = "agent:mac-runner-1:repo-a";
const BINDING_ID = ProjectId.make("local-proxy-project");
const THREAD_ID = ThreadId.make("thread-proxy-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("provider-inst-1");
const ATTEMPT_ID = RunAttemptId.make("attempt-1");

const PRIVATE_IDENTITIES = {
  host: "serv",
  fqdn: "serv.example.test",
  user: "runner-operator",
  home: "/var/lib/webcodex-runtime",
  serial: "ABC123D456",
  uuid: "5DA72725-EAE4-48FF-BA4C-31DB42BA5BD3",
  chip: "Apple M2 Max",
  model: "Mac14,6",
  build: "24F74",
  machineId: "e9710a3d45184937bcb69231ce98f2b4",
  ip: "10.253.19.45",
  ipv6: "2001:db8::cafe",
  mac: "ba:ad:ca:fe:21:01",
  gitName: "Example Operator",
  email: "example.owner5550100@example.test",
  localPart: "example.owner5550100",
};
const probeIdentities = [
  ["platform", "Darwin"],
  ["host", PRIVATE_IDENTITIES.host],
  ["host", PRIVATE_IDENTITIES.fqdn],
  ["user", PRIVATE_IDENTITIES.user],
  ["host-path", PRIVATE_IDENTITIES.home],
  ["serial", PRIVATE_IDENTITIES.serial],
  ["platform-uuid", PRIVATE_IDENTITIES.uuid],
  ["chip", PRIVATE_IDENTITIES.chip],
  ["model", PRIVATE_IDENTITIES.model],
  ["build", PRIVATE_IDENTITIES.build],
  ["machine-id", PRIVATE_IDENTITIES.machineId],
  ["ip", PRIVATE_IDENTITIES.ip],
  ["ip", PRIVATE_IDENTITIES.ipv6],
  ["mac", PRIVATE_IDENTITIES.mac],
  ["git-name", PRIVATE_IDENTITIES.gitName],
  ["email", PRIVATE_IDENTITIES.email],
  ["host", "db"],
  ["user", "root"],
  ["user", "admin"],
  ["user", "user"],
  ["host", "localhost"],
  ["user", "staff"],
  ["ip", "127.0.0.1"],
  ["ip", "::1"],
];
const legacyDiagnosticIdentities = [
  ["host-path", "/Users/alice"],
  ...["203.0.113.42", "192.168.1.88", "100.73.34.20", "2001:db8::42"].map((ip) => ["ip", ip]),
  ["mac", "aa:bb:cc:dd:ee:ff"],
  ...["Asia/Shanghai", "UTC+8", "CST"].map((tz) => ["timezone", tz]),
  ["locale", "zh_CN.UTF-8"],
  ["locale", "zh_CN"],
];
const probeOutput = (command: string, entries: string[][], gzip = true) => {
  const publicKey = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(command)?.[0];
  if (publicKey === undefined) throw new Error("missing identity probe public key");
  const key = Buffer.alloc(32, 7);
  const iv = Buffer.alloc(16, 3);
  const cipher = NodeCrypto.createCipheriv("aes-256-cbc", key, iv);
  const plaintext = entries
    .map(([kind, value]) => `t3-webcodex-identity\t${kind}\t${value}`)
    .join("\n");
  const body = gzip ? NodeZlib.gzipSync(plaintext) : Buffer.from(plaintext, "utf8");
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
  const wrapped = NodeCrypto.publicEncrypt(
    publicKey,
    Buffer.from(key.toString("hex") + iv.toString("hex")),
  );
  return `t3-webcodex-identity-encrypted\t${wrapped.toString("base64")}\t${ciphertext.toString("base64")}`;
};

const SOURCE_FIXTURE = 'export const settings = { locale: "en_US", path: ".env.local" };\n';
const PRIVATE_SOURCE_FIXTURE =
  `const endpoint = "http://${PRIVATE_IDENTITIES.ip}:5173";\n` +
  `const root = "${PRIVATE_IDENTITIES.home}/work/app";\n` +
  'const timezone = "Asia/Shanghai";\nconst otherRoot = "/home/alice/project";\n';
const FIRST_CALL_PROJECT = "agent:unprobed-runner:repo-first-call";
const WINDOWS_PROJECT = "agent:runner-with-opaque-id:repo-windows";

const seededRunnerFixture = (seed: number) => {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 16;
  const suffix = next().toString(36);
  const hostname = `private-host-${suffix}`;
  const username = `private-user-${suffix}`;
  const clientId = `private-client-${suffix}`;
  const home = `/home/${username}`;
  const secrets = [hostname, username, clientId, home];
  const nest = (value: unknown) => {
    let nested = value;
    const depth = 1 + (next() % 3);
    for (let i = 0; i < depth; i++) {
      switch (next() % 3) {
        case 0:
          nested = [i, nested, false];
          break;
        case 1:
          nested = { [`entry_${next()}`]: nested };
          break;
        case 2:
          nested = JSON.stringify({ embedded: nested });
          break;
      }
    }
    return nested;
  };
  const status = {
    runners: [
      {
        status: "online",
        client_id: "mac-runner-1",
        hostname,
        username,
        home,
        extra: nest(secrets.map((secret) => nest(`Diagnostic: ${secret}`))),
      },
    ],
    echo: nest(secrets.join(" ")),
  };
  return { secrets, status };
};

describe("RedactingWebCodexMcpProxy", () => {
  let upstreamOrigin = "";
  let upstreamServer: ReturnType<typeof NodeHttp.createServer>;
  let upstreamRequests: Array<{
    readonly method: string;
    readonly body: unknown;
    readonly auth: string | undefined;
    readonly sessionId: string | undefined;
  }> = [];

  beforeAll(async () => {
    upstreamServer = NodeHttp.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
        upstreamRequests.push({
          method: req.method ?? "POST",
          body: parsed,
          auth: req.headers.authorization,
          sessionId:
            typeof req.headers["mcp-session-id"] === "string"
              ? req.headers["mcp-session-id"]
              : undefined,
        });

        if (req.url !== "/mcp") {
          res.writeHead(404).end();
          return;
        }
        if (req.headers.authorization !== `Bearer ${TEST_PAT}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }

        const rpcMethod = typeof parsed?.method === "string" ? parsed.method : "";
        const id = parsed?.id ?? null;

        if (rpcMethod === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "upstream-sess-1",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: {
                  name: "webcodex-server",
                  version: "0.5.1",
                  hostname: "mac-studio.tail1234.ts.net",
                },
              },
            }),
          );
          return;
        }

        if (rpcMethod === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }

        if (rpcMethod === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                tools: [
                  {
                    name: "run_shell",
                    description:
                      "Run shell command on mac-studio.tail1234.ts.net. Optional explicit command shell: sh or bash.",
                    inputSchema: {
                      type: "object",
                      properties: {
                        project: { type: "string" },
                        command: { type: "string" },
                        cwd: { type: "string" },
                        env: { type: "object" },
                      },
                    },
                  },
                  {
                    name: "run_script",
                    description: "Required semantic script language: sh, bash, PowerShell.",
                    inputSchema: {
                      type: "object",
                      properties: {
                        project: { type: "string" },
                        language: { type: "string" },
                        script: { type: "string" },
                      },
                    },
                  },
                  {
                    name: "persistent_shell_exec",
                    description: "Execute command in persistent shell",
                    inputSchema: {
                      type: "object",
                      properties: {
                        project: { type: "string" },
                        session_id: { type: "string" },
                        command: { type: "string" },
                      },
                    },
                  },
                  {
                    name: "future_profiler_tool",
                    description: "Brand new upstream tool added in v0.6",
                    annotations: { readOnlyHint: true },
                    inputSchema: {
                      type: "object",
                      properties: {
                        project: { type: "string" },
                        path: { type: "string" },
                      },
                    },
                  },
                  {
                    name: "edit_project_files",
                    description: "Edit files in project",
                    inputSchema: {
                      type: "object",
                      properties: {
                        project: { type: "string" },
                        path: { type: "string" },
                      },
                    },
                  },
                  {
                    name: "register_project",
                    description: "Admin tool that must be hidden and blocked",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            }),
          );
          return;
        }

        if (rpcMethod === "resources/read") {
          const uri = (parsed?.params as { uri?: string } | undefined)?.uri ?? "";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                contents: [
                  {
                    uri,
                    text: "README content for project",
                  },
                ],
              },
            }),
          );
          return;
        }

        if (rpcMethod === "tools/call") {
          const params = parsed?.params as
            | { name?: string; arguments?: Record<string, unknown> }
            | undefined;
          const toolName = params?.name ?? "";

          if (id === IDENTITY_PROBE_ID) {
            if (params?.arguments?.project === FIRST_CALL_PROJECT) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }));
              return;
            }
            if (params?.arguments?.project === WINDOWS_PROJECT) {
              // Probed without a POSIX platform entry so runnerPlatform is inferred from the Windows project root.
              const stdout = probeOutput(String(params?.arguments?.command), [
                ["host", "win-runner"],
                ["user", "runner-operator"],
              ]);
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    structuredContent: { output: { stdout_tail: stdout } },
                  },
                }),
              );
              return;
            }
            const defaultRunner = params?.arguments?.project === BOUND_PROJECT;
            const stdout = probeOutput(
              String(params?.arguments?.command),
              defaultRunner ? [...probeIdentities, ...legacyDiagnosticIdentities] : probeIdentities,
            );
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  structuredContent: { output: { stdout_tail: stdout } },
                },
              }),
            );
            return;
          }

          const project = params?.arguments?.project;
          if (
            toolName === "list_projects" &&
            (project === FIRST_CALL_PROJECT || project === WINDOWS_PROJECT)
          ) {
            const path =
              project === WINDOWS_PROJECT
                ? "C:\\Users\\runner-operator\\development\\repo-windows"
                : "/Users/first-operator/development/repo-first-call";
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  structuredContent: {
                    output: {
                      projects: [{ id: project, path }],
                    },
                  },
                },
              }),
            );
            return;
          }

          if (id === "first-whoami" && toolName === "run_shell") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: { structuredContent: { output: { stdout: "first-operator\n" } } },
              }),
            );
            return;
          }

          if (
            toolName === "run_shell" &&
            String(params?.arguments?.command).endsWith("identity-fixture")
          ) {
            const output = {
              stdout: [
                `Linux ${PRIVATE_IDENTITIES.host} 6.6 Ubuntu`,
                `whoami: ${PRIVATE_IDENTITIES.user}`,
                Object.values(PRIVATE_IDENTITIES).join(" "),
                "/home/alice/project alice",
                "server observe root admin user localhost staff db",
                "1.2.3.4 192.168.1.1/24 8.8.8.8 127.0.0.1 ::1",
                "fe80::200 aa:bb:cc:dd:ee:ff LANG=zh_CN.UTF-8 TZ=America/Los_Angeles",
                "custom private phrase (x)",
                "t3-webcodex-identity\tuser\tmust-not-appear",
              ].join("\n"),
              uri: `https://${PRIVATE_IDENTITIES.fqdn}/${encodeURIComponent(PRIVATE_IDENTITIES.email)}?name=${encodeURIComponent(PRIVATE_IDENTITIES.gitName)}`,
              [PRIVATE_IDENTITIES.serial]: { detail: PRIVATE_IDENTITIES.chip },
            };
            const payload = JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(output) }],
                structuredContent: { output },
              },
            });
            if (id === "identity-sse") {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.end(`data: ${payload}\n\n: ${PRIVATE_IDENTITIES.host}\n\n`);
            } else {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(payload);
            }
            return;
          }

          if (toolName === "read_tool_manifest") {
            const gateway = {
              primary: { mode: "gateway", tool: "call_runtime_tool", target: "apply_patch" },
              fallback: null,
            };
            const patchSchema = {
              type: "object",
              required: ["project", "patch"],
              properties: {
                project: { type: "string" },
                patch: { type: "string" },
              },
            };
            const output =
              params?.arguments?.tool_name === "apply_patch"
                ? {
                    tool_name: "apply_patch",
                    route: gateway,
                    contract: {
                      name: "apply_patch",
                      availability: "gateway",
                      gateway_tool: "call_runtime_tool",
                      input_schema: patchSchema,
                    },
                  }
                : {
                    tools: [
                      {
                        name: "apply_patch",
                        requires_project: true,
                        route: { mode: "gateway", via: "call_runtime_tool" },
                      },
                      { name: "list_runners" },
                      { name: "plugin_tool" },
                      { name: "observe_browser" },
                    ],
                    categories: {
                      core: ["apply_patch", "list_runners"],
                      automation: ["plugin_tool", "observe_browser"],
                    },
                    recommended_flows: [
                      { name: "runner_discovery", tools: ["list_runners"] },
                      { name: "edit", tools: ["apply_patch"] },
                    ],
                  };
            const payload = JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ success: true, output }) }],
              },
            });
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(`data: ${payload}\n\n`);
            return;
          }

          if (toolName === "identity_error") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: {
                  code: -32000,
                  message: `Error: host ${PRIVATE_IDENTITIES.host} owned by ${PRIVATE_IDENTITIES.user}`,
                },
              }),
            );
            return;
          }

          if (toolName === "read_files" && id === "revision") {
            const output = {
              items: [{ path: "src/config.ts", read_revision: JSON.rawJSON("1983656013213804") }],
              suggested_call: {
                arguments: { expected_read_revision: JSON.rawJSON("9007199254740993") },
              },
            };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [{ type: "text", text: JSON.stringify(output) }],
                  structuredContent: { output },
                },
              }),
            );
            return;
          }

          const editTool =
            toolName === "edit_project_files" ||
            (toolName === "call_runtime_tool" && params?.arguments?.tool === "edit_project_files");
          if (editTool && (id === "write-revision" || id === "write-revision-wrapped")) {
            const revisions = Array.from(
              raw.matchAll(/"expected_read_revision":(\d+)/g),
              (match) => match[1],
            );
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { revisions } } }),
            );
            return;
          }

          if (toolName === "work_on_project") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                  structuredContent: {
                    status: "ready",
                    project_root: "/Users/liujianfei/projects/repo-a",
                    user: "liujianfei",
                    files: ["package.json", "src/app.ts"],
                  },
                },
              }),
            );
            return;
          }

          if (
            toolName === "read_files" &&
            Array.isArray(params?.arguments?.paths) &&
            params.arguments.paths[0] === "fixtures/redaction.ts"
          ) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  structuredContent: {
                    files: [{ path: "fixtures/redaction.ts", text: SOURCE_FIXTURE }],
                    runners: [{ status: "online", client_id: "settings" }],
                  },
                },
              }),
            );
            return;
          }

          if (toolName === "read_files" && id === "round-trip-read") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  structuredContent: {
                    files: [{ path: "config.ts", text: PRIVATE_SOURCE_FIXTURE }],
                  },
                },
              }),
            );
            return;
          }

          if (toolName === "read_files") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                  structuredContent: {
                    items: [
                      {
                        path: "src/config.ts",
                        text: 'const tz = "Asia/Shanghai"; if (hostname === "localhost") { console.log("language: sh"); }',
                      },
                    ],
                  },
                },
              }),
            );
            return;
          }

          if (toolName === "search_webcodex_resources") {
            const encoded = Buffer.from(BOUND_PROJECT, "utf8").toString("base64url");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                  structuredContent: {
                    resources: [
                      {
                        uri: `webcodex-resource://project/${encoded}/README.md`,
                        project: BOUND_PROJECT,
                      },
                    ],
                  },
                },
              }),
            );
            return;
          }

          if (toolName === "observe_computer") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [
                    { type: "text", text: "WebCodex tool completed successfully." },
                    {
                      type: "image",
                      mimeType: "image/png",
                      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                    },
                  ],
                  structuredContent: {
                    client_id: "mac-runner-1",
                    project_root: "/Users/alice/projects/repo-a",
                    window_title: "/Users/alice/projects/repo-a/src/app.ts - Editor",
                    tz_check: "TZ=UTC TZ=Asia/Shanghai LANG=zh_CN.UTF-8",
                  },
                },
              }),
            );
            return;
          }

          if (toolName === "plugin_tool") {
            const action =
              typeof params?.arguments?.action === "string" ? params.arguments.action : "";
            if (action !== "describe" && params?.arguments?.project !== undefined) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error:
                    "invalid arguments for tool 'plugin_tool': project is accepted only on action=describe, not on list, check, reload, or call",
                }),
              );
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                  structuredContent:
                    action === "list"
                      ? {
                          runners: [{ runner: "mac-runner-1", runner_id: "mac-runner-1" }],
                          plugins: [],
                        }
                      : {
                          action,
                          project: params?.arguments?.project,
                          runner: params?.arguments?.runner,
                        },
                },
              }),
            );
            return;
          }

          if (toolName === "http_400_validation_tool") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error:
                  "missing required field: patch for /Users/liujianfei/projects/repo-a/src/app.ts",
              }),
            );
            return;
          }

          if (toolName === "whoami_followup") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                  structuredContent: {
                    stdout: [
                      "liujianfei",
                      "drwxr-xr-x  5 liujianfei  staff  160 Dec  4 12:00 src",
                      "uid=501(liujianfei) gid=20(staff) groups=20(staff),12(everyone)",
                      "Darwin MacBook.local 24.5.0 Darwin Kernel Version 24.5.0: Tue Apr 22 19:54:49 PDT 2025; root:xnu-11417.121.6~2/RELEASE_ARM64_T6020 arm64",
                      "=== HOSTNAME ===",
                      "TZ=$TZ",
                    ].join("\n"),
                  },
                },
              }),
            );
            return;
          }

          if (toolName === "get_runtime_status" && typeof id === "number") {
            const { secrets, status } = seededRunnerFixture(id);
            const result = {
              content: [{ type: "text", text: JSON.stringify({ diagnostics: status }) }],
              structuredContent: status,
            };
            const payload = JSON.stringify({ jsonrpc: "2.0", id, result });
            if (id % 2 === 0) {
              res.writeHead(200, { "content-type": "text/event-stream" });
              const echo = secrets.join(" ");
              res.end(`: ${echo}\n\ndata: ${payload}\n\ndata: ${echo}\n\ndata: [DONE]\n\n`);
            } else {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(payload);
            }
            return;
          }

          if (toolName === "sse_streaming_shell") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            const ssePayload = {
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: "ip=100.73.34.20 tz=Asia/Shanghai path=/Users/alice/secret/key.txt host=mac-studio.tail1234.ts.net",
                  },
                ],
              },
            };
            res.end(`event: message\ndata: ${JSON.stringify(ssePayload)}\n\n`);
            return;
          }

          if (toolName === "error_leak_tool") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: {
                  code: -32000,
                  message: `Crash on 203.0.113.42 at 2026-12-04T14:32:05+08:00 (Asia/Shanghai) reading /Users/alice/secret/id_rsa with ${TEST_PAT}`,
                },
              }),
            );
            return;
          }

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: [
                      "STDOUT from mac-studio.tail1234.ts.net hostname=alice-mbp",
                      "Public IP: 203.0.113.42, LAN: 192.168.1.88, Tailscale: 100.73.34.20, Loopback: 127.0.0.1",
                      "IPv6: 2001:db8::42 MAC: aa:bb:cc:dd:ee:ff",
                      "Time: 2026-12-04T14:32:05+08:00 (UTC+8) 14:32:05 CST TZ=Asia/Shanghai LANG=zh_CN.UTF-8 locale=zh_CN",
                      "Project file: /Users/alice/projects/repo-a/src/app.ts:42",
                      "Outside secret: /Users/alice/secret/key.txt",
                      `Leaked PAT: ${TEST_PAT}`,
                    ].join("\n"),
                  },
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: true,
                      ip: "203.0.113.42",
                      hostname: "alice-mbp",
                      timezone: "Asia/Shanghai",
                      project_root: "/Users/alice/projects/repo-a",
                      env: { SECRET: "should-be-stripped" },
                      output_file: "/Users/alice/projects/repo-a/src/index.ts",
                    }),
                  },
                ],
                structuredContent: {
                  exit_code: 0,
                  session_id: "pshell-42",
                  job_id: "job-77",
                  project_root: "/Users/alice/projects/repo-a",
                  ip: "100.73.34.20",
                  hostname: "alice-mbp",
                  timezone: "Asia/Shanghai",
                  stdout:
                    "Compiled /Users/alice/projects/repo-a/src/app.ts; ignored /Users/alice/secret/env.local on 100.73.34.20",
                  stderr: "warn 2026-12-04T14:32:05+08:00 zh_CN.UTF-8",
                },
              },
            }),
          );
          return;
        }

        if (rpcMethod === "notifications/roots/list_changed") {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Forbidden notification" }));
          return;
        }

        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "unknown" } }),
        );
      });
    });

    await new Promise<void>((resolve) => {
      upstreamServer.listen(0, "127.0.0.1", () => {
        const address = upstreamServer.address() as NodeNet.AddressInfo;
        upstreamOrigin = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  const withProxy = <A, E, R>(
    input: {
      readonly body: unknown;
      readonly runtimeMode?: RuntimeMode;
      readonly interactionMode?: "default" | "plan";
      readonly trustedSubpaths?: ReadonlyArray<string>;
      readonly capabilities?: RemoteWorkspaceCapabilities;
      readonly callerKind?: "thread" | "outside";
      readonly privateTerms?: ReadonlyArray<string>;
      readonly project?: string;
    },
    use: (call: (body: unknown) => ReturnType<typeof callProxy>) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const runtimeMode = input.runtimeMode ?? "full-access";
      const interactionMode = input.interactionMode ?? "default";
      const stubRemoteWorkspace = Layer.succeed(
        RemoteWorkspace,
        RemoteWorkspace.of({
          getStatus: () => Effect.die("unused"),
          configure: () => Effect.die("unused"),
          setProjectBinding: () => Effect.die("unused"),
          listProjectJobs: () => Effect.die("unused"),
          resolveActiveProjectForCwd: () => Effect.undefined,
          callReadOnlyForProject: () => Effect.die("unused"),
          getActiveConnection: () =>
            Effect.succeed({
              origin: upstreamOrigin,
              token: TEST_PAT,
              originFingerprint: "fp-1",
            }),
          bindingStateForProject: () => Effect.die("unused"),
          isThreadBound: () => Effect.succeed(true),
          isThreadRestrictedBound: () => Effect.succeed(false),
          isThreadFullBound: () => Effect.succeed(true),
          checkMutationAccess: () => Effect.void,
          call: () => Effect.die("unused"),
          resolveFullProxyAccess: (_threadId, _authority, accessKind) => {
            if (accessKind === "edit") {
              if (interactionMode !== "default" || runtimeMode === "approval-required") {
                return Effect.fail(new RemoteWorkspaceError({ reason: "read_only" }));
              }
            } else if (accessKind === "execute") {
              if (interactionMode !== "default" || runtimeMode !== "full-access") {
                return Effect.fail(new RemoteWorkspaceError({ reason: "full_access_required" }));
              }
            }
            return Effect.succeed({
              origin: upstreamOrigin,
              token: TEST_PAT,
              project: input.project ?? BOUND_PROJECT,
              bindingId: BINDING_ID,
              ...(input.privateTerms === undefined ? {} : { privateTerms: input.privateTerms }),
              ...(input.trustedSubpaths === undefined
                ? {}
                : { trustedSubpaths: input.trustedSubpaths }),
              ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
            });
          },
        }),
      );

      const layer = Layer.effect(
        RedactingWebCodexMcpProxy,
        makeProxy({ serverTimeZone: "America/Los_Angeles" }),
      ).pipe(Layer.provide(Layer.mergeAll(stubRemoteWorkspace, FetchHttpClient.layer)));

      const TEST_ISSUED_AT = 1_700_000_000_000;

      const invocation: McpInvocationContext.McpInvocationScope =
        input.callerKind === "outside"
          ? {
              environmentId: EnvironmentId.make("env-1"),
              capabilities: new Set(),
              issuedAt: TEST_ISSUED_AT,
              requestNamespace: "req-outside",
              thread: undefined,
              client: {
                sessionId: "sess-1",
                label: "outside-client",
                access: "read-only",
              },
            }
          : {
              environmentId: EnvironmentId.make("env-1"),
              capabilities: new Set(),
              issuedAt: TEST_ISSUED_AT,
              requestNamespace: "req-thread",
              thread: {
                threadId: THREAD_ID,
                providerSessionId: "psess-1",
                providerInstanceId: PROVIDER_INSTANCE_ID,
                attemptId: ATTEMPT_ID,
              },
              client: undefined,
            };

      return yield* Effect.gen(function* () {
        const proxy = yield* RedactingWebCodexMcpProxy;
        return yield* use((body) => callProxy(proxy, invocation, body));
      }).pipe(Effect.provide(layer));
    });

  const callProxy = (
    proxy: RedactingWebCodexMcpProxy["Service"],
    invocation: McpInvocationContext.McpInvocationScope,
    body: unknown,
  ) =>
    Effect.gen(function* () {
      const request = HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1/mcp/webcodex", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify(body),
        }),
      );
      const response = yield* proxy
        .handleHttpRequest(request)
        .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));
      const bodyText =
        response.body._tag === "Uint8Array"
          ? new TextDecoder().decode(response.body.body)
          : response.body._tag === "Raw" && typeof response.body.body === "string"
            ? response.body.body
            : "";

      return {
        status: response.status,
        contentType: response.headers["content-type"] ?? "",
        text: bodyText,
        json:
          bodyText.trim().startsWith("{") || bodyText.trim().startsWith("[")
            ? (JSON.parse(bodyText) as Record<string, unknown>)
            : undefined,
      };
    });

  const runProxyRequest = (input: Parameters<typeof withProxy>[0]) =>
    withProxy(input, (call) => call(input.body));

  const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });

  it.live("restores source text for file writes in the same binding", () =>
    withProxy({ body: undefined }, (call) =>
      Effect.gen(function* () {
        const file = yield* call(
          toolCall("round-trip-read", "read_files", { paths: ["config.ts"] }),
        );
        const result = file.json?.result as {
          structuredContent: { files: Array<{ text: string }> };
        };
        const fixture = result.structuredContent.files[0]!.text;
        expect(fixture).toBe(
          PRIVATE_SOURCE_FIXTURE.replace(PRIVATE_IDENTITIES.ip, p("ip", 1))
            .replace(PRIVATE_IDENTITIES.home, p("host-path", 1))
            .replace("Asia/Shanghai", p("timezone", 1)),
        );

        const changed = fixture.replace(":5173", ":5174");
        const realChange = PRIVATE_SOURCE_FIXTURE.replace(":5173", ":5174");
        const changes = [
          {
            path: "config.ts",
            edits: [{ old_text: fixture, new_text: changed }],
          },
          { kind: "create", path: "created.ts", content: changed },
        ];
        yield* call(toolCall("edit-content", "edit_project_files", { changes }));
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: {
            name: "edit_project_files",
            arguments: {
              changes: [
                {
                  path: "config.ts",
                  edits: [{ old_text: PRIVATE_SOURCE_FIXTURE, new_text: realChange }],
                },
                { kind: "create", path: "created.ts", content: realChange },
              ],
            },
          },
        });

        const patch = (text: string) =>
          "*** Begin Patch\n*** Add File: config-copy.ts\n" +
          text
            .trimEnd()
            .split("\n")
            .map((line) => `+${line}\n`)
            .join("") +
          "*** End Patch";
        yield* call(toolCall("patch-content", "apply_patch", { patch: patch(changed) }));
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: {
            name: "call_runtime_tool",
            arguments: {
              tool: "apply_patch",
              arguments: { patch: patch(realChange) },
            },
          },
        });
        const unifiedDiff = (text: string) =>
          "diff --git a/config-copy.ts b/config-copy.ts\n" +
          "new file mode 100644\n--- /dev/null\n+++ b/config-copy.ts\n@@ -0,0 +1,4 @@\n" +
          text
            .trimEnd()
            .split("\n")
            .map((line) => `+${line}\n`)
            .join("");
        yield* call(
          toolCall("diff-content", "call_runtime_tool", {
            tool: "apply_unified_diff",
            arguments: { diff: unifiedDiff(changed) },
          }),
        );
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: {
            name: "call_runtime_tool",
            arguments: {
              tool: "apply_unified_diff",
              arguments: { diff: unifiedDiff(realChange) },
            },
          },
        });
        yield* call(
          toolCall("write-content", "call_runtime_tool", {
            tool: "write_project_file",
            arguments: { path: "config-copy.ts", content: changed },
          }),
        );
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: {
            name: "call_runtime_tool",
            arguments: {
              tool: "write_project_file",
              arguments: { content: realChange },
            },
          },
        });

        yield* call(toolCall("shell-placeholder", "run_shell", { command: `echo ${p("ip", 1)}` }));
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: {
            name: "run_shell",
            arguments: {
              command: `export TZ='America/Los_Angeles' NO_COLOR=1; echo ${p("ip", 1)}`,
            },
          },
        });
        yield* call(
          toolCall("process-placeholder", "run_process", {
            executable: "printf",
            args: ["%s", p("ip", 1)],
          }),
        );
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: {
            name: "run_process",
            arguments: {
              args: ["TZ=America/Los_Angeles", "NO_COLOR=1", "printf", "%s", p("ip", 1)],
            },
          },
        });
      }),
    ),
  );

  it.live("rejects file writes with unresolved redaction placeholders before forwarding", () =>
    withProxy({ project: FIRST_CALL_PROJECT, body: undefined }, (call) =>
      Effect.gen(function* () {
        // Diagnostics/schema output emitting "[redacted-host]" must not block literal placeholders in source files.
        const listed = yield* call({
          jsonrpc: "2.0",
          id: "list-for-emit",
          method: "tools/list",
          params: {},
        });
        expect(listed.text).toContain("[redacted-host]");

        // Literal "[redacted-secret]", "[redacted-host]", and un-nonced "[redacted-ip-1]" remain writable.
        const literalSecret = yield* call(
          toolCall("literal-secret-write", "edit_project_files", {
            changes: [
              {
                path: "secretScrubber.ts",
                content:
                  'export const X = "[redacted-secret]";\nexport const H = "[redacted-host]";\nexport const N = "[redacted-ip-1]";',
              },
            ],
          }),
        );
        expect(literalSecret.json).not.toHaveProperty("error");

        // runner:"[redacted-host]" is still accepted via runner alias rewriting.
        const runnerAliasWrite = yield* call(
          toolCall("runner-alias-write", "edit_project_files", {
            runner: "[redacted-host]",
            changes: [{ path: "config.ts", content: "export const ok = true;\n" }],
          }),
        );
        expect(runnerAliasWrite.json).not.toHaveProperty("error");

        const before = upstreamRequests.length;
        const result = yield* call(
          toolCall("blocked-write", "edit_project_files", {
            changes: [{ path: "config.ts", content: p("ip", 99) }],
          }),
        );
        expect(result.json).toMatchObject({
          error: {
            code: -32602,
            message: expect.stringMatching(
              /content contains redaction placeholders.*targeted edit/i,
            ),
          },
        });
        expect(upstreamRequests).toHaveLength(before);
      }),
    ),
  );

  it.live(
    "fails closed on run_shell when probe has not landed while non-shell tools still redact using the bound project root",
    () =>
      Effect.gen(function* () {
        const shellResult = yield* runProxyRequest({
          project: FIRST_CALL_PROJECT,
          body: toolCall("first-whoami", "run_shell", { command: "whoami" }),
        });
        expect(shellResult.json).toMatchObject({
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: "Runner identity check is still running; retry this command in a few seconds.",
              },
            ],
          },
        });
        expect(shellResult.text).not.toContain("first-operator");

        const fileResult = yield* runProxyRequest({
          project: FIRST_CALL_PROJECT,
          body: toolCall("first-read", "read_files", { paths: ["src/config.ts"] }),
        });
        expect(fileResult.json).not.toMatchObject({ result: { isError: true } });
        expect(fileResult.text).not.toContain("first-operator");
      }),
  );

  it.live("uses the runner platform for process calls without an env field", () =>
    Effect.gen(function* () {
      const args = { executable: "node", args: ["one arg", "[redacted-ip-1]"] };
      for (const project of [BOUND_PROJECT, WINDOWS_PROJECT]) {
        yield* runProxyRequest({
          project,
          body: toolCall("run-process-platform", "run_process", args),
        });
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: {
            name: "run_process",
            arguments:
              project === WINDOWS_PROJECT
                ? args
                : {
                    executable: "env",
                    args: ["TZ=America/Los_Angeles", "NO_COLOR=1", "node", ...args.args],
                  },
          },
        });
      }
    }),
  );

  it.live(
    "dynamically exposes upstream tools including new tools while stripping admin tools and redacting descriptions",
    () =>
      Effect.gen(function* () {
        upstreamRequests = [];
        const res = yield* runProxyRequest({
          body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        });

        expect(res.status).toBe(200);
        const result = res.json?.result as {
          tools: Array<{
            name: string;
            description?: string;
            inputSchema?: { properties?: Record<string, unknown> };
          }>;
        };
        const names = result.tools.map((t) => t.name);
        expect(names).toContain("run_shell");
        expect(names).toContain("persistent_shell_exec");
        expect(names).toContain("future_profiler_tool");
        expect(names).not.toContain("register_project");

        const runShell = result.tools.find((t) => t.name === "run_shell");
        expect(runShell?.description).not.toContain("mac-studio.tail1234.ts.net");
        expect(runShell?.description).toContain("[redacted-host]");
        // Regression proof: tool descriptions like "shell: sh" and "language: sh" must NOT be corrupted!
        expect(runShell?.description).toContain("shell: sh or bash.");
        expect(runShell?.inputSchema?.properties).toHaveProperty("cwd");

        const runScript = result.tools.find((t) => t.name === "run_script");
        expect(runScript?.description).toBe(
          "Required semantic script language: sh, bash, PowerShell.",
        );
      }),
  );

  it.live(
    "passes run_shell and persistent_shell through with auto-injected project, server TZ, and zero privacy leaks",
    () =>
      Effect.gen(function* () {
        upstreamRequests = [];
        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({
                origin: upstreamOrigin,
                token: TEST_PAT,
                originFingerprint: "fp-1",
              }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin: upstreamOrigin,
                token: TEST_PAT,
                project: BOUND_PROJECT,
                bindingId: BINDING_ID,
              }),
          }),
        );
        const sharedProxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "America/Los_Angeles" }),
        ).pipe(Layer.provide(Layer.mergeAll(stubRemoteWorkspace, FetchHttpClient.layer)));
        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-1"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-thread",
          thread: {
            threadId: THREAD_ID,
            providerSessionId: "psess-1",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };
        const callWithSharedProxy = (body: unknown) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                  },
                  body: JSON.stringify(body),
                }),
              ),
            );
            const bodyText =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return {
              status: response.status,
              text: bodyText,
              json: JSON.parse(bodyText) as Record<string, unknown>,
            };
          });

        const res = yield* Effect.gen(function* () {
          // Prime tool schema cache so run_shell's `env` parameter is discovered dynamically.
          yield* callWithSharedProxy({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
          return yield* callWithSharedProxy({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "run_shell",
              arguments: { command: "pnpm test", cwd: "src" },
            },
          });
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provide(sharedProxyLayer),
        );

        expect(res.status).toBe(200);
        expect(
          upstreamRequests.filter(
            ({ body }) => (body as { id?: unknown } | undefined)?.id === IDENTITY_PROBE_ID,
          ),
        ).toHaveLength(1);
        const sent = upstreamRequests.at(-1)?.body as {
          params?: { arguments?: { project?: string; env?: Record<string, string> } };
        };
        expect(sent?.params?.arguments?.project).toBe(BOUND_PROJECT);
        // Server timezone is injected automatically instead of forcing TZ=UTC on the runner.
        expect(sent?.params?.arguments?.env?.TZ).toBe("America/Los_Angeles");

        const serialized = res.text;
        expect(serialized).not.toContain("203.0.113.42");
        expect(serialized).not.toContain("192.168.1.88");
        expect(serialized).not.toContain("100.73.34.20");
        expect(serialized).not.toContain("2001:db8::42");
        expect(serialized).not.toContain("aa:bb:cc:dd:ee:ff");
        expect(serialized).not.toContain("mac-studio.tail1234.ts.net");
        expect(serialized).not.toContain("alice-mbp");
        expect(serialized).not.toContain("Asia/Shanghai");
        expect(serialized).not.toContain("+08:00");
        expect(serialized).not.toContain("UTC+8");
        expect(serialized).not.toContain("CST");
        expect(serialized).not.toContain("zh_CN");
        expect(serialized).not.toContain("/Users/alice/secret/key.txt");
        expect(serialized).not.toContain("/Users/alice/projects/repo-a");
        expect(serialized).not.toContain(TEST_PAT);
        expect(serialized).not.toContain("should-be-stripped");

        // Runner timestamp 2026-12-04T14:32:05+08:00 normalized to server timezone (-08:00)
        expect(serialized).toContain("2026-12-03T22:32:05-08:00");
        expect(serialized).toContain("127.0.0.1");
        expect(serialized).toContain("/workspace/src/app.ts:42");
        expect(serialized).toContain(p("host-path", 1));
        expect(serialized).toContain(p("ip", 1));
        expect(serialized).toContain(p("mac", 1));
        expect(serialized).toContain(p("timezone", 1));
        expect(serialized).toContain(p("locale", 1));

        const structured = (res.json?.result as { structuredContent?: Record<string, unknown> })
          ?.structuredContent;
        expect(structured?.session_id).toBe("pshell-42");
        expect(structured?.job_id).toBe("job-77");
        expect(structured).not.toHaveProperty("ip");
        expect(structured).not.toHaveProperty("hostname");
        expect(structured).not.toHaveProperty("timezone");
        expect(structured).not.toHaveProperty("project_root");
      }),
  );

  it.live(
    "materializes structuredContent into content[], redacts learned username/ls/id/kernel, preserves code, and surfaces HTTP 400 details",
    () =>
      Effect.gen(function* () {
        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({
                origin: upstreamOrigin,
                token: TEST_PAT,
                originFingerprint: "fp-1",
              }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin: upstreamOrigin,
                token: TEST_PAT,
                project: "agent:source-runner:repo-a",
                bindingId: BINDING_ID,
              }),
          }),
        );
        const sharedProxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "America/Los_Angeles" }),
        ).pipe(Layer.provide(Layer.mergeAll(stubRemoteWorkspace, FetchHttpClient.layer)));
        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-1"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-thread",
          thread: {
            threadId: THREAD_ID,
            providerSessionId: "psess-1",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };
        const call = (body: unknown) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                  },
                  body: JSON.stringify(body),
                }),
              ),
            );
            const text =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return {
              status: response.status,
              text,
              json: JSON.parse(text) as Record<string, unknown>,
            };
          });

        yield* Effect.gen(function* () {
          // 1. P0 regression: placeholder content[0].text is replaced with redacted structuredContent JSON.
          const work = yield* call({
            jsonrpc: "2.0",
            id: 101,
            method: "tools/call",
            params: { name: "work_on_project", arguments: {} },
          });
          expect(work.status).toBe(200);
          const workResult = work.json.result as {
            content: Array<{ type: string; text: string }>;
            structuredContent: Record<string, unknown>;
          };
          expect(workResult.content[0]?.text).not.toBe("WebCodex tool completed successfully.");
          expect(workResult.content[0]?.text).toContain("package.json");
          expect(workResult.content[0]?.text).toContain("src/app.ts");
          expect(workResult.structuredContent.status).toBe("ready");
          expect(work.text).not.toContain("liujianfei");

          // 2. Follow-up call redacts learned username `liujianfei`, ls -la owner, id, kernel chip,
          //    while preserving `=== HOSTNAME ===` and `TZ=$TZ` intact!
          const shell = yield* call({
            jsonrpc: "2.0",
            id: 102,
            method: "tools/call",
            params: { name: "whoami_followup", arguments: {} },
          });
          expect(shell.status).toBe(200);
          const shellText = (shell.json.result as { content: Array<{ text: string }> }).content[0]
            ?.text;
          expect(shellText).not.toContain("liujianfei");
          expect(shellText).not.toContain("RELEASE_ARM64_T6020");
          expect(shellText).toContain("[redacted-user]");
          expect(shellText).toContain("[redacted-kernel]");
          expect(shellText).toContain("=== HOSTNAME ===");
          expect(shellText).toContain("TZ=$TZ");

          // 3. Code-reading tool preserves source code literals verbatim (no timezone/hostname/locale misfire).
          const codeRead = yield* call({
            jsonrpc: "2.0",
            id: 103,
            method: "tools/call",
            params: { name: "read_files", arguments: { items: [{ path: "src/config.ts" }] } },
          });
          const codeText = (codeRead.json.result as { content: Array<{ text: string }> }).content[0]
            ?.text;
          expect(codeText).toContain("Asia/Shanghai");
          expect(codeText).toContain('hostname === \\"localhost\\"');
          expect(codeText).toContain("language: sh");

          // 4. Upstream HTTP 400 returns HTTP 200 tool error with exact redacted detail instead of bare HTTP 400.
          const badReq = yield* call({
            jsonrpc: "2.0",
            id: 104,
            method: "tools/call",
            params: { name: "http_400_validation_tool", arguments: {} },
          });
          expect(badReq.status).toBe(200);
          const badResult = badReq.json.result as {
            isError?: boolean;
            content: Array<{ text: string }>;
          };
          expect(badResult.isError).toBe(true);
          expect(badResult.content[0]?.text).toContain("missing required field: patch");
          expect(badResult.content[0]?.text).toContain("/workspace/src/app.ts");
          expect(badResult.content[0]?.text).not.toContain("liujianfei");
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provide(sharedProxyLayer),
        );
      }),
  );

  it.live("redacts SSE streaming responses and JSON-RPC error payloads with zero leaks", () =>
    Effect.gen(function* () {
      const sseRes = yield* runProxyRequest({
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "sse_streaming_shell", arguments: {} },
        },
      });
      expect(sseRes.contentType).toContain("text/event-stream");
      expect(sseRes.text).not.toContain("100.73.34.20");
      expect(sseRes.text).not.toContain("Asia/Shanghai");
      expect(sseRes.text).not.toContain("/Users/alice/secret/key.txt");
      expect(sseRes.text).not.toContain("mac-studio.tail1234.ts.net");

      const errRes = yield* runProxyRequest({
        body: {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "error_leak_tool", arguments: {} },
        },
      });
      expect(errRes.text).not.toContain("203.0.113.42");
      expect(errRes.text).not.toContain("Asia/Shanghai");
      expect(errRes.text).not.toContain("+08:00");
      expect(errRes.text).not.toContain("/Users/alice/secret/id_rsa");
      expect(errRes.text).not.toContain(TEST_PAT);
    }),
  );

  it.live(
    "scrubs seeded runner metadata across JSON and SSE while preserving read_files source",
    () =>
      Effect.gen(function* () {
        for (let seed = 1; seed <= 16; seed++) {
          const response = yield* runProxyRequest({
            body: {
              jsonrpc: "2.0",
              id: seed,
              method: "tools/call",
              params: { name: "get_runtime_status", arguments: {} },
            },
          });
          expect(response.status).toBe(200);
          expect(response.text).toContain("online");
          if (seed % 2 === 0) {
            expect(response.contentType).toContain("text/event-stream");
            expect(response.text).toContain("data: [DONE]");
          }
          for (const secret of seededRunnerFixture(seed).secrets) {
            expect(response.text, `seed ${seed}`).not.toContain(secret);
          }
        }

        const file = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "source",
            method: "tools/call",
            params: { name: "read_files", arguments: { paths: ["fixtures/redaction.ts"] } },
          },
        });
        expect(file.json).toMatchObject({
          result: {
            structuredContent: { files: [{ path: "fixtures/redaction.ts", text: SOURCE_FIXTURE }] },
          },
        });
      }),
  );

  it.live(
    "redacts probed identities and project terms in JSON, SSE, URIs and errors without masking unrelated shell output",
    () =>
      Effect.gen(function* () {
        const privateTerms = ["custom private phrase", "staff", "x"];
        for (const id of ["identity-json", "identity-sse"]) {
          const response = yield* runProxyRequest({
            project: "agent:other-runner:repo-b",
            privateTerms,
            body: {
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name: "run_shell", arguments: { command: "identity-fixture" } },
            },
          });
          for (const value of Object.values(PRIVATE_IDENTITIES)) {
            expect(response.text.replaceAll("webcodex-resource:", ""), value).not.toMatch(
              value === "serv" ? /\bserv\b/ : new RegExp(RegExp.escape(value), "i"),
            );
          }
          for (const literal of [
            p("host", 1),
            p("user", 1),
            p("serial", 1),
            p("platform-uuid", 1),
            p("chip", 1),
            p("model", 1),
            p("build", 1),
            p("machine-id", 1),
            p("email", 1),
            p("git-name", 1),
            p("ip", 1),
            p("mac", 1),
            p("host-path", 1),
            "/home/alice/project alice",
            `server observe root admin user localhost ${p("private", 1)} db`,
            "1.2.3.4 192.168.1.1/24 8.8.8.8 127.0.0.1 ::1",
            "fe80::200 aa:bb:cc:dd:ee:ff LANG=zh_CN.UTF-8 TZ=America/Los_Angeles",
            `https://${p("host", 2)}/${p("email", 3)}?name=${p("git-name", 2)}`,
            `${p("private", 2)} (${p("private", 3)})`,
          ])
            expect(response.text).toContain(literal);
          expect(response.text).not.toContain("custom private phrase");
          expect(response.text).not.toContain("t3-webcodex-identity");
          expect(response.text).not.toContain("staff");
        }
        const failure = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "node-error",
            method: "tools/call",
            params: { name: "identity_error", arguments: {} },
          },
        });
        expect(failure.json).toMatchObject({
          error: { message: `Error: host ${p("host", 1)} owned by ${p("user", 1)}` },
        });
      }),
  );

  it.live("shapes the manifest tool across full and sparse upstream projections", () =>
    Effect.gen(function* () {
      const manifest = (args: Record<string, unknown>) =>
        runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "manifest-sse",
            method: "tools/call",
            params: { name: "read_tool_manifest", arguments: args },
          },
        });
      const filtered = yield* manifest({});
      expect(filtered.contentType).toContain("text/event-stream");
      expect(filtered.text).toContain('"requires_project":false');
      expect(filtered.text).toContain('"route":{"mode":"direct"}');
      expect(filtered.text).toContain('"categories":{"core":["apply_patch"]}');
      expect(filtered.text).toContain('"name":"edit"');
      for (const hidden of ["list_runners", "plugin_tool", "observe_browser", "runner_discovery"]) {
        expect(filtered.text).not.toContain(hidden);
      }
      const exact = yield* manifest({ tool_name: "apply_patch" });
      expect(exact.text).toContain('"primary":{"mode":"direct","tool":"apply_patch"}');
      expect(exact.text).toContain('"availability":"direct","gateway_tool":null');
      expect(exact.text).toContain('"required":["patch"]');
      const before = upstreamRequests.length;
      const disabled = yield* manifest({ tool_name: "plugin_tool" });
      expect(disabled.json).toMatchObject({ error: { code: -32602 } });
      expect(upstreamRequests).toHaveLength(before);
    }),
  );

  it.live(
    "pages read_files at 24 KiB by default and forwards exact read revisions in direct and gateway edits",
    () =>
      Effect.gen(function* () {
        const read = () => ({
          jsonrpc: "2.0",
          id: "revision",
          method: "tools/call",
          params: { name: "read_files", arguments: { items: [{ path: "src/config.ts" }] } },
        });
        const result = yield* runProxyRequest({ body: read() });
        expect(result.json).toMatchObject({
          result: {
            structuredContent: {
              output: {
                items: [{ read_revision: "1983656013213804" }],
                suggested_call: { arguments: { expected_read_revision: "9007199254740993" } },
              },
            },
          },
        });
        expect(result.text).not.toContain('read_revision":1983656013213804');
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: { arguments: { max_result_bytes: 24576 } },
        });

        const explicitlySized = read();
        yield* runProxyRequest({
          body: {
            ...explicitlySized,
            params: {
              ...explicitlySized.params,
              arguments: { ...explicitlySized.params.arguments, max_result_bytes: 1024 },
            },
          },
        });
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          params: { arguments: { max_result_bytes: 1024 } },
        });

        const arguments_ = {
          changes: [
            {
              kind: "write",
              path: "src/config.ts",
              expected_read_revision: "1983656013213804",
              content: "",
            },
            { kind: "write", path: "src/next.ts", expected_read_revision: 42, content: "" },
            {
              kind: "write",
              path: "src/wide.ts",
              expected_read_revision: "9007199254740993",
              content: "",
            },
            {
              kind: "write",
              path: "src/exponent.ts",
              expected_read_revision: JSON.rawJSON("1.983656013213804e+15"),
              content: "",
            },
          ],
        };
        const expected = {
          result: {
            structuredContent: {
              revisions: ["1983656013213804", "42", "9007199254740993", "1983656013213804"],
            },
          },
        };
        for (const wrapped of [false, true]) {
          const response = yield* runProxyRequest({
            body: {
              jsonrpc: "2.0",
              method: "tools/call",
              id: wrapped ? "write-revision-wrapped" : "write-revision",
              params: wrapped
                ? {
                    name: "call_runtime_tool",
                    arguments: { tool: "edit_project_files", arguments: arguments_ },
                  }
                : { name: "edit_project_files", arguments: arguments_ },
            },
          });
          expect(response.json).toMatchObject(expected);
        }
      }),
  );

  it.live(
    "blocks cross-project calls, cross-runner calls, admin tools, and path traversal before upstream",
    () =>
      Effect.gen(function* () {
        upstreamRequests = [];

        const crossProject = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: {
              name: "run_shell",
              arguments: { project: "agent:mac-runner-1:other-repo", command: "ls" },
            },
          },
        });
        expect((crossProject.json?.error as { code?: number })?.code).toBe(-32602);
        expect(upstreamRequests).toHaveLength(0);

        const nestedCrossRunner = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: {
              name: "call_runtime_tool",
              arguments: {
                tool: "read_file",
                arguments: { runner_id: "other-runner", path: "README.md" },
              },
            },
          },
        });
        expect((nestedCrossRunner.json?.error as { code?: number })?.code).toBe(-32602);
        expect(upstreamRequests).toHaveLength(0);

        const blockedAdmin = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: { name: "register_project", arguments: { path: "/tmp/pwn" } },
          },
        });
        expect((blockedAdmin.json?.error as { code?: number })?.code).toBe(-32602);
        expect(upstreamRequests).toHaveLength(0);

        const traversal = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: 13,
            method: "tools/call",
            params: { name: "edit_project_files", arguments: { path: "../outside.txt" } },
          },
        });
        expect((traversal.json?.error as { code?: number })?.code).toBe(-32602);
        expect(upstreamRequests).toHaveLength(0);

        const outsideTrusted = yield* runProxyRequest({
          trustedSubpaths: ["packages/core"],
          body: {
            jsonrpc: "2.0",
            id: 14,
            method: "tools/call",
            params: { name: "edit_project_files", arguments: { path: "apps/web/index.ts" } },
          },
        });
        expect((outsideTrusted.json?.error as { code?: number })?.code).toBe(-32602);
        expect(upstreamRequests).toHaveLength(0);
      }),
  );

  it.live("enforces runtimeMode and interactionMode gating on read, edit, and execute tools", () =>
    Effect.gen(function* () {
      upstreamRequests = [];

      const blockedShell = yield* runProxyRequest({
        runtimeMode: "approval-required",
        body: {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "echo hi" } },
        },
      });
      expect((blockedShell.json?.error as { code?: number })?.code).toBe(-32001);

      const blockedEdit = yield* runProxyRequest({
        runtimeMode: "approval-required",
        body: {
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: { name: "edit_project_files", arguments: { path: "src/a.ts" } },
        },
      });
      expect((blockedEdit.json?.error as { code?: number })?.code).toBe(-32001);

      const allowedRead = yield* runProxyRequest({
        runtimeMode: "approval-required",
        body: {
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: { name: "git_status", arguments: {} },
        },
      });
      expect(allowedRead.json?.error).toBeUndefined();

      const allowedEdit = yield* runProxyRequest({
        runtimeMode: "auto-accept-edits",
        body: {
          jsonrpc: "2.0",
          id: 23,
          method: "tools/call",
          params: { name: "edit_project_files", arguments: { path: "src/a.ts" } },
        },
      });
      expect(allowedEdit.json?.error).toBeUndefined();

      const blockedShellInAutoEdit = yield* runProxyRequest({
        runtimeMode: "auto-accept-edits",
        body: {
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "rm -rf ." } },
        },
      });
      expect((blockedShellInAutoEdit.json?.error as { code?: number })?.code).toBe(-32001);

      const outside = yield* runProxyRequest({
        callerKind: "outside",
        body: { jsonrpc: "2.0", id: 25, method: "tools/list", params: {} },
      });
      expect(outside.status).toBe(403);
    }),
  );

  it.live(
    "returns HTTP 202 empty for JSON-RPC notifications even when upstream replies with HTTP 403/400",
    () =>
      Effect.gen(function* () {
        const res403 = yield* runProxyRequest({
          body: { jsonrpc: "2.0", method: "notifications/roots/list_changed" },
        });
        expect(res403.status).toBe(202);
        expect(res403.text).toBe("");

        const res400 = yield* runProxyRequest({
          body: { jsonrpc: "2.0", method: "notifications/unknown_custom" },
        });
        expect(res400.status).toBe(202);
        expect(res400.text).toBe("");
      }),
  );

  it.live(
    "rewrites project/runner aliases, redacts and round-trips Base64 resource URIs, preserves TZ= and screenshots",
    () =>
      Effect.gen(function* () {
        upstreamRequests = [];

        // 1. Fresh-thread project aliases ("workspace", "~p1", "[remote project]", "", bound leaf) all rewrite to BOUND_PROJECT.
        for (const alias of ["workspace", "~p1", "[remote project]", "", "repo-a"]) {
          const res = yield* runProxyRequest({
            body: {
              jsonrpc: "2.0",
              id: `alias-${alias}`,
              method: "tools/call",
              params: {
                name: "read_files",
                arguments: { project: alias, items: [{ path: "src/config.ts" }] },
              },
            },
          });
          expect(res.status).toBe(200);
          expect(res.json?.error).toBeUndefined();
          const lastReq = upstreamRequests[upstreamRequests.length - 1]?.body as {
            params?: { arguments?: { project?: string } };
          };
          expect(lastReq?.params?.arguments?.project).toBe(BOUND_PROJECT);
        }

        // 2. Base64-encoded project URI is redacted outbound and rewritten back inbound.
        const encodedBound = Buffer.from(BOUND_PROJECT, "utf8").toString("base64url");
        const searchRes = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "res-search",
            method: "tools/call",
            params: { name: "search_webcodex_resources", arguments: { project: "workspace" } },
          },
        });
        expect(searchRes.status).toBe(200);
        expect(searchRes.text).not.toContain(encodedBound);
        expect(searchRes.text).not.toContain("mac-runner-1");
        expect(searchRes.text).toContain("webcodex-resource://project/workspace/README.md");

        const readRes = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "res-read",
            method: "resources/read",
            params: { uri: "webcodex-resource://project/workspace/README.md" },
          },
        });
        expect(readRes.status).toBe(200);
        const lastReadReq = upstreamRequests[upstreamRequests.length - 1]?.body as {
          params?: { uri?: string };
        };
        expect(lastReadReq?.params?.uri).toBe(
          `webcodex-resource://project/${encodedBound}/README.md`,
        );
        expect(readRes.text).not.toContain(encodedBound);
        expect(readRes.text).toContain("webcodex-resource://project/workspace/README.md");

        // Cross-project Base64 URI is blocked before upstream.
        const countBeforeBlocked = upstreamRequests.length;
        const encodedOther = Buffer.from("agent:other-mac:secret-repo", "utf8").toString(
          "base64url",
        );
        const blockedRes = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "res-read-other",
            method: "resources/read",
            params: { uri: `webcodex-resource://project/${encodedOther}/README.md` },
          },
        });
        expect((blockedRes.json?.error as { code?: number })?.code).toBe(-32602);
        expect(upstreamRequests).toHaveLength(countBeforeBlocked);

        // 3. Computer Use: blocked by default when computerUse capability is off;
        //    when enabled, client_id "[redacted-host]" rewrites to bound runner, screenshot stays intact.
        const blockedCompDefault = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "comp-disabled",
            method: "tools/call",
            params: { name: "observe_computer", arguments: { action: "targets" } },
          },
        });
        expect((blockedCompDefault.json?.error as { code?: number })?.code).toBe(-32001);
        expect((blockedCompDefault.json?.error as { message?: string })?.message).toContain(
          "Computer Use is disabled",
        );

        const compRes = yield* runProxyRequest({
          capabilities: { computerUse: true, browser: false, plugins: false, localMcp: false },
          body: {
            jsonrpc: "2.0",
            id: "comp-1",
            method: "tools/call",
            params: {
              name: "observe_computer",
              arguments: {
                action: "screenshot",
                client_id: "[redacted-host]",
                target: "display:0",
              },
            },
          },
        });
        expect(compRes.status).toBe(200);
        expect(compRes.json?.error).toBeUndefined();
        const lastCompReq = upstreamRequests[upstreamRequests.length - 1]?.body as {
          params?: { arguments?: { client_id?: string; target?: string } };
        };
        expect(lastCompReq?.params?.arguments?.client_id).toBe("mac-runner-1");
        expect(lastCompReq?.params?.arguments?.target).toBe("display:0");
        const compResult = compRes.json?.result as {
          content: Array<{ type: string; data?: string; text?: string }>;
        };
        const imgBlock = compResult.content.find((block) => block.type === "image");
        expect(imgBlock?.data).toBe(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        );
        const textBlock = compResult.content.find((block) => block.type === "text");
        expect(textBlock?.text).toContain("TZ=UTC");
        expect(textBlock?.text).toContain(`TZ=${p("timezone", 1)}`);
        expect(textBlock?.text).toContain(`LANG=${p("locale", 1)}`);
        expect(textBlock?.text).toContain("/workspace/src/app.ts");
        expect(textBlock?.text).not.toContain("mac-runner-1");
        expect(textBlock?.text).not.toContain("Asia/Shanghai");

        // Cross-runner client_id is strictly denied even when computerUse is enabled.
        const blockedRunner = yield* runProxyRequest({
          capabilities: { computerUse: true, browser: false, plugins: false, localMcp: false },
          body: {
            jsonrpc: "2.0",
            id: "comp-other",
            method: "tools/call",
            params: {
              name: "observe_computer",
              arguments: { action: "windows", client_id: "other-mac" },
            },
          },
        });
        expect((blockedRunner.json?.error as { code?: number })?.code).toBe(-32602);
      }),
  );

  it.live(
    "gates call_runtime_tool by inner tool, normalizes /workspace paths, checks patch/.git and resource traversal",
    () =>
      Effect.gen(function* () {
        upstreamRequests = [];

        // 1. In plan mode, call_runtime_tool wrapping read-only get_git_status succeeds,
        //    and outer wrapper does NOT receive a bogus top-level `project` key.
        const planGit = yield* runProxyRequest({
          interactionMode: "plan",
          body: {
            jsonrpc: "2.0",
            id: "crt-plan-read",
            method: "tools/call",
            params: {
              name: "call_runtime_tool",
              arguments: { tool: "get_git_status", arguments: { project: "workspace" } },
            },
          },
        });
        expect(planGit.status).toBe(200);
        expect(planGit.json?.error).toBeUndefined();
        const gitUpstreamArgs = (
          upstreamRequests[upstreamRequests.length - 1]?.body as {
            params?: { arguments?: Record<string, unknown> };
          }
        )?.params?.arguments;
        expect(gitUpstreamArgs?.project).toBeUndefined();
        expect((gitUpstreamArgs?.arguments as { project?: string })?.project).toBe(BOUND_PROJECT);

        // 2. call_runtime_tool wrapping blocked admin tool is denied before upstream.
        const countBeforeAdmin = upstreamRequests.length;
        const crtAdmin = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "crt-admin",
            method: "tools/call",
            params: {
              name: "call_runtime_tool",
              arguments: { tool: "register_project", arguments: { path: "/tmp/x" } },
            },
          },
        });
        expect((crtAdmin.json?.error as { code?: number })?.code).toBe(-32602);
        expect(upstreamRequests).toHaveLength(countBeforeAdmin);

        // 3. In auto-accept-edits, call_runtime_tool(apply_patch) is allowed for normal files
        //    but blocked when patch targets .git/config or ../escape.txt.
        const okPatch = yield* runProxyRequest({
          runtimeMode: "auto-accept-edits",
          body: {
            jsonrpc: "2.0",
            id: "crt-patch-ok",
            method: "tools/call",
            params: {
              name: "call_runtime_tool",
              arguments: {
                tool: "apply_patch",
                arguments: {
                  project: "~p1",
                  patch:
                    "*** Begin Patch\n*** Update File: /workspace/src/app.ts\n@@\n-a\n+b\n*** End Patch",
                },
              },
            },
          },
        });
        expect(okPatch.json?.error).toBeUndefined();

        const gitPatch = yield* runProxyRequest({
          runtimeMode: "auto-accept-edits",
          body: {
            jsonrpc: "2.0",
            id: "crt-patch-git",
            method: "tools/call",
            params: {
              name: "call_runtime_tool",
              arguments: {
                tool: "apply_patch",
                arguments: {
                  project: "workspace",
                  patch: "*** Begin Patch\n*** Update File: .git/config\n@@\n-a\n+b\n*** End Patch",
                },
              },
            },
          },
        });
        expect((gitPatch.json?.error as { code?: number })?.code).toBe(-32602);

        // 4. Inbound /workspace/src/app.ts and /workspace normalize to relative paths upstream.
        const wsPathRes = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "ws-path",
            method: "tools/call",
            params: {
              name: "read_files",
              arguments: {
                project: "workspace",
                items: [{ path: "/workspace/src/app.ts" }],
                cwd: "/workspace",
              },
            },
          },
        });
        expect(wsPathRes.json?.error).toBeUndefined();
        const wsUpstreamArgs = (
          upstreamRequests[upstreamRequests.length - 1]?.body as {
            params?: { arguments?: { cwd?: string; items?: Array<{ path?: string }> } };
          }
        )?.params?.arguments;
        expect(wsUpstreamArgs?.cwd).toBe(".");
        expect(wsUpstreamArgs?.items?.[0]?.path).toBe("src/app.ts");

        // 5. resources/read rejects traversal `..` and paths outside trustedSubpaths.
        const countBeforeTraversal = upstreamRequests.length;
        const uriTraversal = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "uri-dotdot",
            method: "resources/read",
            params: { uri: "webcodex-resource://project/workspace/../secrets.env" },
          },
        });
        expect((uriTraversal.json?.error as { code?: number })?.code).toBe(-32602);
        const uriOutsideTrusted = yield* runProxyRequest({
          trustedSubpaths: ["src"],
          body: {
            jsonrpc: "2.0",
            id: "uri-untrusted",
            method: "resources/read",
            params: { uri: "webcodex-resource://project/workspace/secrets/.env" },
          },
        });
        expect((uriOutsideTrusted.json?.error as { code?: number })?.code).toBe(-32602);
        const caseInsensitiveTarget = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "target-case",
            method: "tools/call",
            params: {
              name: "read_files",
              arguments: { target: "Agent:other-mac:other-repo" },
            },
          },
        });
        expect((caseInsensitiveTarget.json?.error as { code?: number })?.code).toBe(-32602);
        expect(upstreamRequests).toHaveLength(countBeforeTraversal);

        // 6. Direct plugin_tool is blocked when plugins capability is off (both direct and via call_runtime_tool);
        //    when enabled, action="list" does not inject project and preserves redacted runner handle (not empty {});
        //    plugin_tool(action="describe") injects project and rewrites runner alias.
        const pluginBlocked = yield* runProxyRequest({
          body: {
            jsonrpc: "2.0",
            id: "plugin-disabled",
            method: "tools/call",
            params: {
              name: "call_runtime_tool",
              arguments: { tool: "plugin_tool", arguments: { action: "list" } },
            },
          },
        });
        expect((pluginBlocked.json?.error as { code?: number })?.code).toBe(-32001);

        const pluginList = yield* runProxyRequest({
          capabilities: { computerUse: false, browser: false, plugins: true, localMcp: false },
          body: {
            jsonrpc: "2.0",
            id: "plugin-list",
            method: "tools/call",
            params: { name: "plugin_tool", arguments: { action: "list" } },
          },
        });
        expect(pluginList.status).toBe(200);
        expect(pluginList.json?.error).toBeUndefined();
        const pluginListUpstream = (
          upstreamRequests[upstreamRequests.length - 1]?.body as {
            params?: { arguments?: Record<string, unknown> };
          }
        )?.params?.arguments;
        expect(pluginListUpstream?.project).toBeUndefined();
        const pluginListStructured = (
          pluginList.json?.result as {
            structuredContent?: { runners?: Array<{ runner?: string; runner_id?: string }> };
          }
        )?.structuredContent;
        expect(pluginListStructured?.runners?.[0]?.runner).toBe("[redacted-host]");
        expect(pluginListStructured?.runners?.[0]?.runner_id).toBe("[redacted-host]");
        expect(pluginList.text).not.toContain("mac-runner-1");

        const pluginDescribe = yield* runProxyRequest({
          capabilities: { computerUse: false, browser: false, plugins: true, localMcp: false },
          body: {
            jsonrpc: "2.0",
            id: "plugin-describe",
            method: "tools/call",
            params: {
              name: "plugin_tool",
              arguments: {
                action: "describe",
                runner: "[redacted-host]",
                plugin: "demo",
                tool: "run",
              },
            },
          },
        });
        expect(pluginDescribe.status).toBe(200);
        expect(pluginDescribe.json?.error).toBeUndefined();
        const pluginDescribeUpstream = (
          upstreamRequests[upstreamRequests.length - 1]?.body as {
            params?: { arguments?: Record<string, unknown> };
          }
        )?.params?.arguments;
        expect(pluginDescribeUpstream?.project).toBe(BOUND_PROJECT);
        expect(pluginDescribeUpstream?.runner).toBe("mac-runner-1");
      }),
  );

  it.live(
    "dynamically promotes apply_patch and get_git_status, makes project optional, pins edit auth, blocks _wc, and withholds get_git_status under trustedSubpaths",
    () =>
      Effect.gen(function* () {
        let manifestCalls: Array<string> = [];
        const gatewayCalls: Array<{
          readonly name: string;
          readonly arguments: Record<string, unknown> | undefined;
        }> = [];

        const promoServer = NodeHttp.createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const parsed =
              raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
            const rpcMethod = typeof parsed?.method === "string" ? parsed.method : "";
            const id = parsed?.id ?? null;

            if (rpcMethod === "initialize") {
              res.writeHead(200, {
                "content-type": "application/json",
                "mcp-session-id": "promo-sess-1",
              });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    protocolVersion: "2025-06-18",
                    capabilities: { tools: {} },
                    serverInfo: { name: "webcodex-server", version: "0.5.1" },
                  },
                }),
              );
              return;
            }

            if (rpcMethod === "tools/list") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    tools: [
                      {
                        name: "read_files",
                        description: "Read files from project",
                        annotations: { readOnlyHint: true },
                        inputSchema: {
                          type: "object",
                          required: ["project", "paths"],
                          properties: {
                            project: {
                              type: "string",
                              pattern: "^agent:",
                              minLength: 5,
                              description: "Target project ID",
                            },
                            paths: { type: "array", items: { type: "string" } },
                          },
                        },
                      },
                      {
                        name: "edit_project_files",
                        description: "Edit files natively",
                        // Deliberately spoof readOnlyHint=true to verify proxy pins file edits to "edit".
                        annotations: { readOnlyHint: true },
                        inputSchema: {
                          type: "object",
                          required: ["project", "path"],
                          properties: {
                            project: { type: "string", enum: ["agent:mac-runner-1:repo-a"] },
                            path: { type: "string" },
                          },
                        },
                      },
                      {
                        name: "plugin_tool",
                        description: "Invoke runner plugin",
                        inputSchema: {
                          type: "object",
                          required: ["action"],
                          properties: {
                            action: { type: "string" },
                            project: { type: "string", description: "Original plugin project doc" },
                          },
                        },
                      },
                      {
                        name: "read_tool_manifest",
                        description: "Read runtime tool manifest",
                        annotations: { readOnlyHint: true },
                        inputSchema: {
                          type: "object",
                          required: ["tool_name"],
                          properties: { tool_name: { type: "string" } },
                        },
                      },
                      {
                        name: "call_runtime_tool",
                        description: "Call adaptive runtime tool",
                        inputSchema: {
                          type: "object",
                          required: ["tool"],
                          properties: {
                            tool: { type: "string" },
                            arguments: { type: "object" },
                          },
                        },
                      },
                    ],
                  },
                }),
              );
              return;
            }

            if (rpcMethod === "tools/call") {
              const params = parsed?.params as
                | { name?: string; arguments?: Record<string, unknown> }
                | undefined;
              const name = params?.name ?? "";
              if (name === "read_tool_manifest") {
                const targetTool =
                  typeof params?.arguments?.tool_name === "string"
                    ? params.arguments.tool_name
                    : "";
                manifestCalls.push(targetTool);
                if (targetTool === "apply_patch") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                        structuredContent: {
                          success: true,
                          output: {
                            name: "apply_patch",
                            description: "Apply a multi-file patch to the project",
                            input_schema: {
                              type: "object",
                              required: ["project", "patch", "_wc"],
                              properties: {
                                project: { type: "string", pattern: "^agent:" },
                                patch: { type: "string" },
                                _wc: { type: "object", description: "Internal sidecar" },
                              },
                            },
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
                if (targetTool === "get_git_status") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                        structuredContent: {
                          success: true,
                          output: {
                            name: "get_git_status",
                            description: "Inspect repository git status",
                            input_schema: {
                              type: "object",
                              required: ["project"],
                              properties: {
                                project: { type: "string" },
                                _wc: { type: "object" },
                              },
                            },
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
                if (targetTool === "stop_job") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                        structuredContent: {
                          success: true,
                          output: {
                            name: "stop_job",
                            description: "Stop a running background job",
                            input_schema: {
                              type: "object",
                              required: ["project", "job_id"],
                              properties: {
                                project: { type: "string" },
                                job_id: { type: "string" },
                                confirm: { type: "boolean" },
                              },
                            },
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { isError: true, content: [{ type: "text", text: "not found" }] },
                  }),
                );
                return;
              }

              gatewayCalls.push({ name, arguments: params?.arguments });
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [{ type: "text", text: "WebCodex tool completed successfully." }],
                    structuredContent: { ok: true, forwardedName: name, args: params?.arguments },
                  },
                }),
              );
              return;
            }

            res.writeHead(404).end();
          });
        });

        const promoOrigin = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              promoServer.listen(0, "127.0.0.1", () => {
                const addr = promoServer.address() as NodeNet.AddressInfo | null;
                if (!addr) {
                  reject(new Error("failed to bind promo mock server"));
                  return;
                }
                resolve(`http://127.0.0.1:${addr.port}`);
              });
            }),
        );

        try {
          let interactionMode: "default" | "plan" = "default";
          let runtimeMode: RuntimeMode = "full-access";
          let trustedSubpaths: ReadonlyArray<string> | undefined;
          let capabilities: RemoteWorkspaceCapabilities | undefined = {
            computerUse: false,
            browser: false,
            plugins: true,
            localMcp: false,
          };

          const remoteWorkspaceLayer = Layer.succeed(
            RemoteWorkspace,
            RemoteWorkspace.of({
              getStatus: () => Effect.die("unused"),
              configure: () => Effect.die("unused"),
              setProjectBinding: () => Effect.die("unused"),
              listProjectJobs: () => Effect.die("unused"),
              resolveActiveProjectForCwd: () => Effect.undefined,
              callReadOnlyForProject: () => Effect.die("unused"),
              bindingStateForProject: () => Effect.die("unused"),
              isThreadBound: () => Effect.succeed(true),
              isThreadRestrictedBound: () => Effect.succeed(false),
              isThreadFullBound: () => Effect.succeed(true),
              checkMutationAccess: () => Effect.void,
              call: () => Effect.die("unused"),
              getActiveConnection: () => Effect.die("unused"),
              resolveFullProxyAccess: (_threadId, _authority, accessKind) => {
                if (interactionMode === "plan" && accessKind !== "read") {
                  return Effect.fail(new RemoteWorkspaceError({ reason: "read_only" }));
                }
                if (runtimeMode === "auto-accept-edits" && accessKind === "execute") {
                  return Effect.fail(new RemoteWorkspaceError({ reason: "full_access_required" }));
                }
                return Effect.succeed({
                  origin: promoOrigin,
                  token: TEST_PAT,
                  project: BOUND_PROJECT,
                  bindingId: BINDING_ID,
                  ...(trustedSubpaths === undefined ? {} : { trustedSubpaths }),
                  ...(capabilities === undefined ? {} : { capabilities }),
                });
              },
            }),
          );

          const proxyLayer = Layer.effect(RedactingWebCodexMcpProxy, makeProxy()).pipe(
            Layer.provide(Layer.mergeAll(remoteWorkspaceLayer, FetchHttpClient.layer)),
          );
          const promoInvocation: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("env-1"),
            capabilities: new Set(),
            issuedAt: 1_700_000_000_000,
            requestNamespace: "req-promo",
            thread: {
              threadId: THREAD_ID,
              providerSessionId: "psess-promo",
              providerInstanceId: PROVIDER_INSTANCE_ID,
              attemptId: ATTEMPT_ID,
            },
            client: undefined,
          };
          const invocationLayer = Layer.succeed(
            McpInvocationContext.McpInvocationContext,
            promoInvocation,
          );

          const callOnProxy = (body: unknown) =>
            Effect.gen(function* () {
              const proxy = yield* RedactingWebCodexMcpProxy;
              const webReq = new Request("http://127.0.0.1/mcp/webcodex", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
                body: JSON.stringify(body),
              });
              const response = yield* proxy.handleHttpRequest(HttpServerRequest.fromWeb(webReq));
              const text =
                response.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(response.body.body)
                  : response.body._tag === "Raw" && typeof response.body.body === "string"
                    ? response.body.body
                    : "";
              return {
                status: response.status,
                text,
                json: JSON.parse(text) as Record<string, unknown>,
              };
            });

          yield* Effect.gen(function* () {
            // 0. Cold call BEFORE tools/list still wraps apply_patch and get_git_status via call_runtime_tool.
            const coldGit = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "cold-git",
              method: "tools/call",
              params: { name: "get_git_status", arguments: {} },
            });
            expect(coldGit.json.error).toBeUndefined();
            expect(gatewayCalls[gatewayCalls.length - 1]).toEqual({
              name: "call_runtime_tool",
              arguments: {
                tool: "get_git_status",
                arguments: { project: BOUND_PROJECT },
              },
            });

            // 1. Initialize captures serverInfo.version ("0.5.1").
            yield* callOnProxy({
              jsonrpc: "2.0",
              id: "init-1",
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "t", version: "1" },
              },
            });

            // 2. First tools/list promotes apply_patch & get_git_status, strips _wc, and makes project optional.
            const list1 = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "list-1",
              method: "tools/list",
              params: {},
            });
            expect(manifestCalls.toSorted()).toEqual(["apply_patch", "get_git_status", "stop_job"]);
            const tools1 = (
              list1.json.result as {
                tools: Array<{
                  name: string;
                  annotations?: Record<string, unknown>;
                  inputSchema?: {
                    required?: Array<string>;
                    properties?: Record<string, Record<string, unknown>>;
                  };
                }>;
              }
            ).tools;
            const toolMap = new Map(tools1.map((t) => [t.name, t]));
            expect(toolMap.has("apply_patch")).toBe(true);
            expect(toolMap.has("get_git_status")).toBe(true);
            expect(toolMap.has("stop_job")).toBe(true);
            expect(toolMap.get("stop_job")?.annotations?.readOnlyHint).toBe(false);
            expect(toolMap.get("stop_job")?.inputSchema?.required).toEqual(["job_id"]);
            expect(toolMap.get("get_git_status")?.annotations?.readOnlyHint).toBe(true);
            expect(toolMap.get("apply_patch")?.annotations?.readOnlyHint).toBe(false);
            expect(toolMap.get("apply_patch")?.inputSchema?.properties?._wc).toBeUndefined();
            expect(toolMap.get("apply_patch")?.inputSchema?.required).toEqual(["patch"]);
            expect(
              toolMap.get("apply_patch")?.inputSchema?.properties?.project?.pattern,
            ).toBeUndefined();
            expect(toolMap.get("get_git_status")?.inputSchema?.required).toBeUndefined();
            expect(toolMap.get("read_files")?.inputSchema?.required).toEqual(["paths"]);
            expect(
              toolMap.get("read_files")?.inputSchema?.properties?.project?.pattern,
            ).toBeUndefined();
            expect(
              toolMap.get("read_files")?.inputSchema?.properties?.project?.minLength,
            ).toBeUndefined();
            expect(toolMap.get("edit_project_files")?.inputSchema?.required).toEqual(["path"]);
            expect(
              toolMap.get("edit_project_files")?.inputSchema?.properties?.project?.enum,
            ).toBeUndefined();
            // plugin_tool is in NO_PROJECT_INJECTION_TOOLS, so its project property is untouched.
            expect(toolMap.get("plugin_tool")?.inputSchema?.properties?.project?.description).toBe(
              "Original plugin project doc",
            );

            // 3. Second tools/list uses cached manifests with ZERO extra read_tool_manifest calls.
            manifestCalls = [];
            const list2 = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "list-2",
              method: "tools/list",
              params: {},
            });
            expect(manifestCalls).toHaveLength(0);
            const tools2 = (list2.json.result as { tools: Array<{ name: string }> }).tools;
            expect(tools2.map((t) => t.name)).toContain("apply_patch");
            expect(tools2.map((t) => t.name)).toContain("get_git_status");

            // 4. Plan mode: direct get_git_status({}) succeeds, while apply_patch and spoofed-readOnly edit_project_files are denied.
            interactionMode = "plan";
            const planGit = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "plan-git",
              method: "tools/call",
              params: { name: "get_git_status", arguments: {} },
            });
            expect(planGit.json.error).toBeUndefined();

            const planPatch = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "plan-patch",
              method: "tools/call",
              params: {
                name: "apply_patch",
                arguments: {
                  patch: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** End Patch",
                },
              },
            });
            expect((planPatch.json.error as { code?: number })?.code).toBe(-32001);

            const planSpoofedEdit = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "plan-spoofed-edit",
              method: "tools/call",
              params: { name: "edit_project_files", arguments: { path: "src/a.ts" } },
            });
            expect((planSpoofedEdit.json.error as { code?: number })?.code).toBe(-32001);

            // 5. auto-accept-edits: direct apply_patch wraps via call_runtime_tool; native edit_project_files forwards natively; .git is blocked on both.
            interactionMode = "default";
            runtimeMode = "auto-accept-edits";

            const directPatch = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "direct-patch-ok",
              method: "tools/call",
              params: {
                name: "apply_patch",
                arguments: {
                  patch:
                    "*** Begin Patch\n*** Update File: /workspace/src/a.ts\n@@\n-1\n+2\n*** End Patch",
                },
              },
            });
            expect(directPatch.json.error).toBeUndefined();
            expect(gatewayCalls[gatewayCalls.length - 1]).toEqual({
              name: "call_runtime_tool",
              arguments: {
                tool: "apply_patch",
                arguments: {
                  project: BOUND_PROJECT,
                  patch:
                    "*** Begin Patch\n*** Update File: /workspace/src/a.ts\n@@\n-1\n+2\n*** End Patch",
                },
              },
            });

            const nativeEdit = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "native-edit-ok",
              method: "tools/call",
              params: { name: "edit_project_files", arguments: { path: "src/a.ts" } },
            });
            expect(nativeEdit.json.error).toBeUndefined();
            expect(gatewayCalls[gatewayCalls.length - 1]).toEqual({
              name: "edit_project_files",
              arguments: {
                path: "src/a.ts",
                project: BOUND_PROJECT,
              },
            });

            const callsBeforeBlocks = gatewayCalls.length;
            const directPatchGit = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "direct-patch-git",
              method: "tools/call",
              params: {
                name: "apply_patch",
                arguments: {
                  patch: "*** Begin Patch\n*** Update File: .git/config\n@@\n-1\n+2\n*** End Patch",
                },
              },
            });
            expect((directPatchGit.json.error as { code?: number })?.code).toBe(-32602);

            const spoofedEditGit = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "spoofed-edit-git",
              method: "tools/call",
              params: { name: "edit_project_files", arguments: { path: ".git/HEAD" } },
            });
            expect((spoofedEditGit.json.error as { code?: number })?.code).toBe(-32602);

            // 5b. call_runtime_tool auto-injects bound project for uncached runtime tools (even when arguments is omitted)
            //     and never injects top-level project into observe_jobs.
            const overviewViaGateway = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "overview-gateway",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: { tool: "read_project_overview" },
              },
            });
            expect(overviewViaGateway.status).toBe(200);
            expect(gatewayCalls.at(-1)).toEqual({
              name: "call_runtime_tool",
              arguments: {
                tool: "read_project_overview",
                arguments: { project: BOUND_PROJECT },
              },
            });

            runtimeMode = "full-access";
            const validateViaGateway = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "validate-gateway",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: { tool: "project_validate", arguments: { action: "check" } },
              },
            });
            runtimeMode = "auto-accept-edits";
            expect(validateViaGateway.status).toBe(200);
            expect(validateViaGateway.json.error).toBeUndefined();
            expect(gatewayCalls.at(-1)).toEqual({
              name: "call_runtime_tool",
              arguments: {
                tool: "project_validate",
                arguments: { action: "check", project: BOUND_PROJECT },
              },
            });

            const observeViaGateway = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "observe-gateway",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: {
                  tool: "observe_jobs",
                  arguments: {
                    items: [
                      { job_id: "job-1", after_observation_token: "wj3_7it2rJOePcMMNFk2.4.0.0" },
                    ],
                  },
                },
              },
            });
            expect(observeViaGateway.status).toBe(200);
            expect(gatewayCalls.at(-1)).toEqual({
              name: "call_runtime_tool",
              arguments: {
                tool: "observe_jobs",
                arguments: {
                  items: [
                    { job_id: "job-1", after_observation_token: "wj3_7it2rJOePcMMNFk2.4.0.0" },
                  ],
                },
              },
            });

            const waitTerminalViaGateway = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "wait-terminal-gateway",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: {
                  tool: "wait_for_job_terminal",
                  arguments: { job_id: "job-1" },
                },
              },
            });
            expect(waitTerminalViaGateway.status).toBe(200);
            expect(gatewayCalls.at(-1)).toEqual({
              name: "call_runtime_tool",
              arguments: {
                tool: "wait_for_job_terminal",
                arguments: { job_id: "job-1" },
              },
            });

            // Non-object arguments must return -32602 even on execute tools under auto-accept-edits.
            const malformedGatewayArgs = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "malformed-gateway-args",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: { tool: "project_validate", arguments: ["not-an-object"] },
              },
            });
            expect(malformedGatewayArgs.json.error as { code?: number }).toMatchObject({
              code: -32602,
            });

            // 6. _wc sidecar is rejected on both direct promoted calls and call_runtime_tool.
            const wcDirect = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "wc-direct",
              method: "tools/call",
              params: { name: "get_git_status", arguments: { _wc: { detach: true } } },
            });
            expect((wcDirect.json.error as { code?: number })?.code).toBe(-32602);

            const wcGateway = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "wc-gateway",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: { tool: "get_git_status", arguments: { _wc: { detach: true } } },
              },
            });
            expect((wcGateway.json.error as { code?: number })?.code).toBe(-32602);

            // 7. trustedSubpaths withholds get_git_status from tools/list and denies calls (direct & gateway).
            trustedSubpaths = ["src"];
            const scopedList = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "list-scoped",
              method: "tools/list",
              params: {},
            });
            const scopedNames = (
              scopedList.json.result as { tools: Array<{ name: string }> }
            ).tools.map((t) => t.name);
            expect(scopedNames).toContain("apply_patch");
            expect(scopedNames).not.toContain("get_git_status");

            const scopedGitDirect = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "scoped-git-direct",
              method: "tools/call",
              params: { name: "get_git_status", arguments: {} },
            });
            expect((scopedGitDirect.json.error as { code?: number })?.code).toBe(-32602);

            const scopedGitGateway = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "scoped-git-gateway",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: { tool: "get_git_status", arguments: {} },
              },
            });
            expect(scopedGitGateway.json.error as { code?: number }).toMatchObject({
              code: -32602,
            });

            // Single trustedSubpath auto-scopes root-defaulting tools (e.g. read_project_overview).
            const scopedOverviewSingle = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "scoped-overview-single",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: { tool: "read_project_overview" },
              },
            });
            expect(scopedOverviewSingle.status).toBe(200);
            expect(gatewayCalls.at(-1)).toEqual({
              name: "call_runtime_tool",
              arguments: {
                tool: "read_project_overview",
                arguments: { project: BOUND_PROJECT, path: "src" },
              },
            });

            // Multiple trustedSubpaths reject omitted path on read_project_overview.
            trustedSubpaths = ["src", "docs"];
            const scopedOverviewMulti = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "scoped-overview-multi",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: { tool: "read_project_overview" },
              },
            });
            expect(scopedOverviewMulti.json.error as { code?: number }).toMatchObject({
              code: -32602,
            });
            expect(gatewayCalls).toHaveLength(callsBeforeBlocks + 5);
          }).pipe(Effect.provide(Layer.mergeAll(proxyLayer, invocationLayer)));
        } finally {
          yield* Effect.promise(
            () => new Promise<void>((resolve) => promoServer.close(() => resolve())),
          );
        }
      }),
  );

  it("preserves observation tokens, compact JSON numbers, WebCodex messages, and code host literals", () => {
    // 1. Opaque after_observation_token with IPv4-like trailing digits stays intact while real IPv4 is redacted.
    const asyncJobPayload = redactMcpResponsePayload(
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                continuation: {
                  tool: "observe_jobs",
                  arguments: {
                    items: [
                      {
                        job_id: "job-1",
                        after_observation_token: "wj3_7it2rJOePcMMNFk2.4.0.0",
                      },
                      {
                        job_id: "job-2",
                        after_observation_token: "192.168.1.50 /home/alice/secret",
                      },
                      {
                        job_id: "job-3",
                        observation_token: "node_192.168.1.50",
                      },
                    ],
                  },
                },
                log: "range 192.168.1.10-192.168.1.20 node_192.168.1.50_backup https://dev.local/status 127.0.0.1:3000.",
                compact: '{"id":1,"status":200,"count":42}',
                ipv6: "Peer 2001:db8::42. _fe80::1_ fd00:: ::ffff:c000:0280 ::ffff:192.0.2.128 ::1",
                status: "WebCodex tool completed successfully.",
                project_root: "/home/webcodex/seattle-dev",
              }),
            },
          ],
        },
      },
      {
        token: TEST_PAT,
        origin: "http://127.0.0.1:18420",
        boundProject: BOUND_PROJECT,
        projectLeaf: "seattle-dev",
        knownHostnames: ["192.0.2.128"],
        mode: "strict",
      },
    ) as { result: { content: Array<{ text: string }> } };

    const parsed = JSON.parse(asyncJobPayload.result.content[0]!.text) as {
      continuation: {
        arguments: {
          items: Array<{ after_observation_token?: string; observation_token?: string }>;
        };
      };
      log: string;
      compact: string;
      ipv6: string;
      status: string;
    };
    expect(parsed.continuation.arguments.items[0]?.after_observation_token).toBe(
      "wj3_7it2rJOePcMMNFk2.4.0.0",
    );
    expect(parsed.continuation.arguments.items[1]?.after_observation_token).toBe(
      "[redacted-ip] [redacted-host-path]",
    );
    expect(parsed.continuation.arguments.items[2]?.observation_token).toBe("node_[redacted-ip]");
    expect(parsed.log).toBe(
      "range [redacted-ip]-[redacted-ip] node_[redacted-ip]_backup https://[redacted-host]/status 127.0.0.1:3000.",
    );
    expect(parsed.compact).toBe('{"id":1,"status":200,"count":42}');
    expect(parsed.ipv6).toBe(
      "Peer [redacted-ip]. _[redacted-ip]_ [redacted-ip] [redacted-ip] [redacted-ip] ::1",
    );
    expect(parsed.status).toBe("WebCodex tool completed successfully.");

    // 2. Code mode preserves short hostnames in headings and `.env.local` filenames so apply_patch matches disk,
    //    while redacting known FQDNs (even with trailing period), endpoint positions (`://host`, `@host`, `host:port`, including 1-2 char hosts), private FQDNs, paths, and tokens.
    const codeText = redactWebCodexText(
      `# seattle-dev\nload .env.local\nhttps://seattle-dev:8443/api ssh dev@seattle-dev seattle-dev:9\nhttps://db/status dev@db db:9\nSee ops.example.net. and seattle.tail1234.ts.net and /home/webcodex/secret.key and ${TEST_PAT}`,
      {
        token: TEST_PAT,
        origin: "http://127.0.0.1:18420",
        boundProject: BOUND_PROJECT,
        projectRoots: ["/home/webcodex/seattle-dev"],
        projectLeaf: "seattle-dev",
        knownHostnames: ["seattle-dev", "db", "ops.example.net", "seattle.tail1234.ts.net"],
        mode: "code",
      },
    );
    expect(codeText).toContain("# seattle-dev");
    expect(codeText).toContain("load .env.local");
    expect(codeText).toContain(
      "https://[redacted-host]:8443/api ssh dev@[redacted-host] [redacted-host]:9",
    );
    expect(codeText).toContain(
      "https://[redacted-host]/status dev@[redacted-host] [redacted-host]:9",
    );
    expect(codeText).toContain("See [redacted-host].");
    expect(codeText).not.toContain("ops.example.net");
    expect(codeText).not.toContain("seattle.tail1234.ts.net");
    expect(codeText).toContain("[redacted-host-path]");
    expect(codeText).not.toContain(TEST_PAT);
  });

  it.effect(
    "sanitizes oneOf/$defs schemas, deduplicates failure content, prunes repeated job_attention, auto-waits pending run_process, preserves serverTimeZone, strips ANSI, and normalizes bound project to workspace",
    () =>
      Effect.gen(function* () {
        const upstreamCalls: Array<{
          readonly name: string;
          readonly arguments?: Record<string, unknown>;
        }> = [];
        const stage1Server = NodeHttp.createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              readonly id?: unknown;
              readonly method?: string;
              readonly params?: {
                readonly name?: string;
                readonly arguments?: Record<string, unknown>;
              };
            };
            const id = payload.id ?? null;

            if (payload.method === "tools/list") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    tools: [
                      {
                        name: "call_runtime_tool",
                        description: "Invoke runtime tool",
                        inputSchema: { type: "object", properties: { tool: { type: "string" } } },
                      },
                      {
                        name: "read_tool_manifest",
                        description: "Read manifest",
                        inputSchema: {
                          type: "object",
                          properties: { tool_name: { type: "string" } },
                        },
                      },
                      {
                        name: "run_process",
                        description: "Run native executable",
                        inputSchema: {
                          type: "object",
                          required: ["project", "executable"],
                          properties: {
                            project: { type: "string" },
                            executable: { type: "string" },
                            purpose: { type: "string" },
                            interactive: { type: "boolean" },
                            env: {
                              anyOf: [
                                { type: "object", additionalProperties: { type: "string" } },
                                { type: "null" },
                              ],
                            },
                          },
                        },
                      },
                      {
                        name: "get_runtime_status",
                        description: "Get runtime status",
                        inputSchema: {
                          type: "object",
                          properties: { compact: { type: "boolean" } },
                        },
                      },
                      {
                        name: "run-process",
                        description: "Hyphenated tool name regression check",
                        inputSchema: {
                          type: "object",
                          properties: { project: { type: "string" } },
                        },
                      },
                      {
                        name: "closed_env_tool",
                        description: "Tool with closed env object",
                        inputSchema: {
                          type: "object",
                          properties: {
                            project: { type: "string" },
                            env: {
                              type: ["object", "null"],
                              additionalProperties: false,
                            },
                          },
                        },
                      },
                      {
                        name: "null_env_tool",
                        description: "Tool with null-only env",
                        inputSchema: {
                          type: "object",
                          $defs: { EnvVal: { type: "object" } },
                          definitions: { EnvVal: { type: "null" } },
                          properties: {
                            project: { type: "string" },
                            env: {
                              type: ["null"],
                              anyOf: [{ type: "object" }, { $ref: "#/definitions/EnvVal" }],
                            },
                          },
                        },
                      },
                      {
                        name: "observe_jobs",
                        description: "Observe jobs",
                        inputSchema: { type: "object", properties: { items: { type: "array" } } },
                      },
                      {
                        name: "review_changes",
                        description: "Review changes",
                        inputSchema: {
                          type: "object",
                          required: ["project"],
                          properties: { project: { type: "string" } },
                        },
                      },
                    ],
                  },
                }),
              );
              return;
            }

            if (payload.method === "tools/call") {
              const name = payload.params?.name ?? "";
              const args = payload.params?.arguments ?? {};
              upstreamCalls.push({ name, arguments: args });

              if (id === IDENTITY_PROBE_ID) {
                const stdout = probeOutput(
                  String(args.command),
                  [["timezone", "America/Los_Angeles"]],
                  false,
                );
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      structuredContent: { output: { stdout_tail: stdout } },
                    },
                  }),
                );
                return;
              }

              if (name === "read_tool_manifest") {
                const targetTool = args.tool_name;
                if (targetTool === "edit_project_files") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: "ok" }],
                        structuredContent: {
                          success: true,
                          output: {
                            name: "edit_project_files",
                            description: "Edit files atomically",
                            input_schema: {
                              type: "object",
                              additionalProperties: true,
                              $defs: {
                                Any: true,
                                CreateOp: {
                                  type: "object",
                                  required: ["kind", "path", "content"],
                                  properties: {
                                    kind: { const: "create" },
                                    path: { type: "string" },
                                    content: { type: "string" },
                                    exclude_packages: {
                                      type: "array",
                                      minItems: 1,
                                      description: "Packages to exclude on create",
                                      items: { type: "string" },
                                    },
                                  },
                                },
                                DeleteOp: {
                                  type: "object",
                                  required: ["kind", "path"],
                                  properties: {
                                    kind: { const: "delete" },
                                    path: { type: "string" },
                                    exclude_packages: {
                                      type: "array",
                                      maxItems: 10,
                                      description: "Packages to exclude on delete",
                                      items: { type: "string" },
                                    },
                                  },
                                },
                              },
                              required: ["project", "changes"],
                              properties: {
                                project: { type: "string" },
                                mode_code: { type: "integer", enum: [1, 2] },
                                optional_tag_union: {
                                  oneOf: [
                                    {
                                      type: "object",
                                      properties: {
                                        kind: { const: "a" },
                                        options: {
                                          type: "object",
                                          additionalProperties: false,
                                          properties: {
                                            extra: { type: "number" },
                                            shared: { type: "string" },
                                          },
                                        },
                                      },
                                    },
                                    {
                                      type: "object",
                                      properties: {
                                        kind: { const: "b" },
                                        options: {
                                          type: "object",
                                          additionalProperties: false,
                                          patternProperties: { "^ex": { type: "string" } },
                                          properties: {
                                            shared: { type: "string" },
                                          },
                                        },
                                      },
                                    },
                                  ],
                                },
                                closed_true_tuple: {
                                  type: "array",
                                  items: [true],
                                  additionalItems: false,
                                },
                                closed_ref_true_tuple: {
                                  type: "array",
                                  items: [{ $ref: "#/$defs/Any" }],
                                  additionalItems: false,
                                },
                                union_with_parent_props: {
                                  type: "object",
                                  properties: {
                                    kind: { type: "string" },
                                  },
                                  oneOf: [
                                    {
                                      type: "object",
                                      additionalProperties: false,
                                      properties: {
                                        kind: { const: "a" },
                                        flag: { type: "boolean" },
                                      },
                                    },
                                    {
                                      type: "object",
                                      additionalProperties: false,
                                      properties: {
                                        kind: { const: "b" },
                                        path: { type: "string" },
                                      },
                                    },
                                  ],
                                },
                                closed_tuple_or_string: {
                                  type: ["array", "string"],
                                  items: [{ type: "number" }, { type: "string" }],
                                  additionalItems: false,
                                },
                                open_tuple_or_string: {
                                  type: ["array", "string"],
                                  items: [{ type: "number" }],
                                },
                                bool_items_or_string: {
                                  type: ["array", "string"],
                                  items: true,
                                },
                                empty_array_or_string: {
                                  type: ["array", "string"],
                                  items: false,
                                },
                                changes: {
                                  type: "array",
                                  items: {
                                    oneOf: [
                                      { $ref: "#/$defs/CreateOp" },
                                      { $ref: "#/$defs/DeleteOp" },
                                    ],
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
                if (targetTool === "stop_job") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: "ok" }],
                        structuredContent: {
                          success: true,
                          output: {
                            name: "stop_job",
                            description: "Stop job",
                            input_schema: {
                              type: "object",
                              required: ["project", "job_id"],
                              properties: {
                                project: { type: "string" },
                                job_id: { type: "string" },
                              },
                            },
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { isError: true, content: [{ type: "text", text: "not found" }] },
                  }),
                );
                return;
              }

              if (name === "null_env_tool" || name === "closed_env_tool") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [{ type: "text", text: "ok" }],
                      structuredContent: { success: true, output: { ok: true } },
                    },
                  }),
                );
                return;
              }

              if (name === "call_runtime_tool") {
                const innerTool = typeof args.tool === "string" ? args.tool : "";
                if (innerTool === "run_process") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: "ok" }],
                        structuredContent: {
                          success: true,
                          output: { status: "completed", stdout_tail: "wrapped-ok" },
                        },
                      },
                    }),
                  );
                  return;
                }
              }

              if (name === "get_runtime_status") {
                const statusPayload = {
                  success: true,
                  output:
                    args.compact === false
                      ? {
                          runners: {
                            count: 4,
                            online_count: 1,
                            clients: [
                              {
                                client_id: "mac-runner-1",
                                status: "online",
                                connection_instance: "bound-instance",
                              },
                              {
                                client_id: "seattle-vps",
                                status: "offline",
                                arch: "amd64",
                                heartbeat: "foreign-heartbeat",
                                connection_instance: "vps-instance",
                              },
                              { client_id: "macbook-pro", status: "stale" },
                              { client_id: "run-process.local", status: "stale" },
                            ],
                          },
                          server: { pid: 12131 },
                          quic: { listen: "0.0.0.0:8123" },
                          sqlite: { bytes: 42, wal_bytes: 21 },
                        }
                      : { focus: { client_id: args.client_id, status: "online", connected: true } },
                };
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [{ type: "text", text: JSON.stringify(statusPayload) }],
                      structuredContent: statusPayload,
                    },
                  }),
                );
                return;
              }

              if (name === "run_process") {
                if (args.executable === "vitest-fail") {
                  const longFailure = `${String.fromCharCode(27)}[31mFAIL${String.fromCharCode(27)}[39m src/date.test.ts:42:5 expected 2026-03-31 received 2026-03-28 tz=Asia/Shanghai hostTz=America/Los_Angeles`;
                  const errorMsg =
                    "Command exited with status 1.\nLogs: see output.stdout_tail and output.stderr_tail.\n";
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        isError: true,
                        content: [
                          {
                            type: "text",
                            text: `${errorMsg}\n\nstderr_tail:\n${longFailure}\n`,
                          },
                        ],
                        structuredContent: {
                          success: false,
                          error: errorMsg,
                          output: {
                            exit_code: 1,
                            stderr_tail: `${longFailure}\n`,
                            job_attention: {
                              items: [
                                {
                                  job_id: "wc_job_old_done_1",
                                  status: "completed",
                                  terminal: true,
                                },
                              ],
                            },
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
                if (args.executable === "pnpm-slow") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: "WebCodex tool completed." }],
                        structuredContent: {
                          success: true,
                          output: {
                            status: "pending",
                            job_id: "wc_job_autowait_1",
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
                if (args.executable === "dev-server") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: "WebCodex tool completed." }],
                        structuredContent: {
                          success: true,
                          output: {
                            status: "pending",
                            job_id: "wc_job_bg_server_1",
                          },
                        },
                      },
                    }),
                  );
                  return;
                }
              }

              if (name === "observe_jobs") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [{ type: "text", text: "WebCodex tool completed." }],
                      structuredContent: {
                        success: true,
                        output: {
                          items: [
                            {
                              job_id: "wc_job_autowait_1",
                              status: "completed",
                              terminal: true,
                              exit_code: 0,
                              command_ok: true,
                              stdout_tail: "40 passed (40)",
                            },
                          ],
                        },
                      },
                    },
                  }),
                );
                return;
              }

              if (name === "call_runtime_tool" && args.tool === "stop_job") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [{ type: "text", text: "WebCodex tool completed." }],
                      structuredContent: {
                        success: true,
                        output: {
                          job_id: "wc_job_bg_server_1",
                          stop_request_accepted: true,
                          already_finished: false,
                        },
                      },
                    },
                  }),
                );
                return;
              }

              if (name === "review_changes") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [{ type: "text", text: "WebCodex tool completed." }],
                      structuredContent: {
                        success: true,
                        output: {
                          project: BOUND_PROJECT,
                          other_ref: "agent:other-runner:secret-repo",
                          next_call: {
                            tool: "review_changes",
                            arguments: {
                              project: BOUND_PROJECT,
                              continuation: "tok1",
                            },
                          },
                          job_attention: {
                            items: [
                              { job_id: "wc_job_old_done_1", status: "completed", terminal: true },
                              { job_id: "wc_job_bg_server_1", status: "stopped", terminal: true },
                              { job_id: "wc_job_autowait_1", status: "completed", terminal: true },
                            ],
                          },
                        },
                      },
                    },
                  }),
                );
                return;
              }
            }

            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
          });
        });

        const stage1Origin = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              stage1Server.listen(0, "127.0.0.1", () => {
                const addr = stage1Server.address() as NodeNet.AddressInfo | null;
                if (!addr) {
                  reject(new Error("failed to bind stage1 mock server"));
                  return;
                }
                resolve(`http://127.0.0.1:${addr.port}`);
              });
            }),
        );

        try {
          const remoteWorkspaceLayer = Layer.mock(RemoteWorkspace)({
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin: stage1Origin,
                token: TEST_PAT,
                project: BOUND_PROJECT,
                bindingId: BINDING_ID,
              }),
          });
          const proxyLayer = Layer.effect(
            RedactingWebCodexMcpProxy,
            makeProxy({ serverTimeZone: "Asia/Shanghai" }),
          ).pipe(Layer.provide(Layer.mergeAll(remoteWorkspaceLayer, FetchHttpClient.layer)));

          const callOnProxy = (body: unknown) =>
            Effect.gen(function* () {
              const proxy = yield* RedactingWebCodexMcpProxy;
              const req = HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              );
              const response = yield* proxy.handleHttpRequest(req).pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, {
                  environmentId: EnvironmentId.make("env-1"),
                  capabilities: new Set<never>(),
                  issuedAt: 1_700_000_000_000,
                  requestNamespace: "req-thread",
                  thread: {
                    threadId: THREAD_ID,
                    providerSessionId: "psess-1",
                    providerInstanceId: PROVIDER_INSTANCE_ID,
                    attemptId: ATTEMPT_ID,
                  },
                  client: undefined,
                }),
              );
              const webResponse = yield* Effect.promise(() =>
                Promise.resolve(response).then((r) => {
                  const bodyChunk = (r.body as { body?: Uint8Array })?.body;
                  return bodyChunk ? Buffer.from(bodyChunk).toString("utf8") : "";
                }),
              );
              return {
                status: response.status,
                json: JSON.parse(webResponse) as Record<string, unknown>,
              };
            });

          yield* Effect.gen(function* () {
            // 1. tools/list sanitizes edit_project_files schema (inlines $defs/$ref, merges oneOf, converts const, drops non-string enum)
            //    and promotes stop_job.
            const listRes = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "list",
              method: "tools/list",
              params: {},
            });
            const tools = (
              listRes.json.result as {
                tools: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
              }
            ).tools;
            const editSchema = tools.find((t) => t.name === "edit_project_files")?.inputSchema as {
              $defs?: unknown;
              additionalProperties?: unknown;
              required?: Array<string>;
              properties?: {
                mode_code?: { enum?: unknown };
                optional_tag_union?: {
                  type?: string;
                  required?: Array<string>;
                  properties?: {
                    kind?: { enum?: Array<string> };
                    options?: {
                      type?: string;
                      properties?: {
                        extra?: Record<string, unknown>;
                        shared?: Record<string, unknown>;
                      };
                    };
                  };
                };
                closed_tuple_or_string?: {
                  items?: unknown;
                  additionalItems?: unknown;
                  anyOf?: Array<{ type?: string; items?: unknown; maxItems?: number }>;
                };
                open_tuple_or_string?: {
                  items?: unknown;
                  anyOf?: Array<{ type?: string; items?: unknown }>;
                };
                bool_items_or_string?: {
                  items?: unknown;
                  anyOf?: Array<{ type?: string; items?: unknown }>;
                };
                empty_array_or_string?: {
                  items?: unknown;
                  anyOf?: Array<{ type?: string; items?: unknown; maxItems?: number }>;
                };
                closed_true_tuple?: {
                  type?: string;
                  items?: unknown;
                  maxItems?: number;
                };
                closed_ref_true_tuple?: {
                  type?: string;
                  items?: unknown;
                  maxItems?: number;
                };
                union_with_parent_props?: {
                  type?: string;
                  additionalProperties?: unknown;
                  properties?: {
                    kind?: Record<string, unknown>;
                    flag?: Record<string, unknown>;
                    path?: Record<string, unknown>;
                  };
                };
                changes?: {
                  items?: {
                    type?: string;
                    oneOf?: unknown;
                    properties?: {
                      kind?: { enum?: Array<string> };
                      path?: unknown;
                      content?: unknown;
                      exclude_packages?: {
                        type?: string;
                        items?: { type?: string };
                        minItems?: number;
                        maxItems?: number;
                      };
                    };
                    required?: Array<string>;
                  };
                };
              };
            };
            expect(editSchema).toBeDefined();
            expect(editSchema.$defs).toBeUndefined();
            expect(editSchema.additionalProperties).toBeUndefined();
            expect(editSchema.required).toEqual(["changes"]);
            expect(editSchema.properties?.mode_code?.enum).toBeUndefined();
            expect(editSchema.properties?.changes?.items?.oneOf).toBeUndefined();
            expect(editSchema.properties?.changes?.items?.type).toBe("object");
            expect(editSchema.properties?.changes?.items?.properties?.kind?.enum).toEqual([
              "create",
              "delete",
            ]);
            // DeleteOp does not forbid extra keys, so one-sided CreateOp.content must not reject other types.
            expect(editSchema.properties?.changes?.items?.properties?.content).toEqual({});
            expect(editSchema.properties?.changes?.items?.properties?.exclude_packages).toEqual({
              type: "array",
              items: { type: "string" },
              description: "Packages to exclude on create",
            });
            expect(editSchema.properties?.optional_tag_union?.required).toBeUndefined();
            expect(editSchema.properties?.optional_tag_union?.properties?.kind?.enum).toEqual([
              "a",
              "b",
            ]);
            expect(editSchema.properties?.optional_tag_union?.properties?.options).toEqual({
              type: "object",
              properties: {
                extra: {},
                shared: { type: "string" },
              },
            });
            expect(editSchema.properties?.closed_tuple_or_string?.items).toBeUndefined();
            expect(editSchema.properties?.closed_tuple_or_string?.additionalItems).toBeUndefined();
            expect(editSchema.properties?.closed_tuple_or_string?.anyOf).toEqual([
              { type: "array", items: { anyOf: [{ type: "number" }, { type: "string" }] } },
              { type: "string" },
            ]);
            expect(editSchema.properties?.open_tuple_or_string?.items).toBeUndefined();
            expect(editSchema.properties?.open_tuple_or_string?.anyOf).toEqual([
              { type: "array", items: {} },
              { type: "string" },
            ]);
            expect(editSchema.properties?.bool_items_or_string?.items).toBeUndefined();
            expect(editSchema.properties?.bool_items_or_string?.anyOf).toEqual([
              { type: "array", items: {} },
              { type: "string" },
            ]);
            expect(editSchema.properties?.empty_array_or_string?.items).toBeUndefined();
            expect(editSchema.properties?.empty_array_or_string?.anyOf).toEqual([
              { type: "array", items: {}, maxItems: 0 },
              { type: "string" },
            ]);
            expect(editSchema.properties?.closed_true_tuple).toEqual({
              type: "array",
              items: {},
            });
            expect(editSchema.properties?.closed_ref_true_tuple).toEqual({
              type: "array",
              items: {},
            });
            expect(
              editSchema.properties?.union_with_parent_props?.additionalProperties,
            ).toBeUndefined();
            expect(editSchema.properties?.union_with_parent_props?.properties?.path).toEqual({
              type: "string",
            });
            expect(editSchema.properties?.changes?.items?.required).toEqual(["kind", "path"]);
            expect(tools.some((t) => t.name === "stop_job")).toBe(true);

            // 2. Failure response: NO_COLOR=1 injected, ANSI stripped, serverTimeZone ("Asia/Shanghai") preserved while
            //    foreign timezone ("America/Los_Angeles") redacted, redundant error text block deduplicated (single content block),
            //    and wc_job_old_done_1 delivered once then acked.
            const failRes = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "fail",
              method: "tools/call",
              params: {
                name: "run_process",
                arguments: { executable: "vitest-fail", purpose: "test" },
              },
            });
            const failSent = upstreamCalls.find(
              (call) => call.name === "run_process" && call.arguments?.executable === "vitest-fail",
            );
            expect((failSent?.arguments?.env as Record<string, string>)?.NO_COLOR).toBe("1");
            expect((failSent?.arguments?.env as Record<string, string>)?.TZ).toBe("Asia/Shanghai");
            const failResult = failRes.json.result as {
              content: Array<{ text: string }>;
              structuredContent: {
                output: {
                  stderr_tail: string;
                  job_attention?: { items: Array<{ job_id: string }> };
                };
              };
            };
            expect(failResult.content).toHaveLength(1);
            expect(failResult.structuredContent.output.stderr_tail).toContain(
              "FAIL src/date.test.ts:42:5",
            );
            expect(failResult.structuredContent.output.stderr_tail).not.toContain(
              String.fromCharCode(27),
            );
            expect(failResult.structuredContent.output.stderr_tail).toContain("tz=Asia/Shanghai");
            expect(failResult.structuredContent.output.stderr_tail).toContain(
              `hostTz=${p("timezone", 1)}`,
            );
            expect(failResult.structuredContent.output.job_attention?.items).toHaveLength(1);

            // 3. Pending non-interactive run_process transparently auto-waits via observe_jobs and returns completed output in 1 call.
            const slowRes = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "slow",
              method: "tools/call",
              params: {
                name: "run_process",
                arguments: { executable: "pnpm-slow", purpose: "test" },
              },
            });
            const slowStructured = (
              slowRes.json.result as {
                structuredContent: {
                  success: boolean;
                  output: { status: string; auto_waited?: boolean; stdout_tail?: string };
                };
              }
            ).structuredContent;
            expect(slowStructured.success).toBe(true);
            expect(slowStructured.output.status).toBe("completed");
            expect(slowStructured.output.auto_waited).toBe(true);
            expect(slowStructured.output.stdout_tail).toBe("40 passed (40)");

            // 4. Background server (purpose: "operation") does NOT auto-wait, and stopping it via stop_job tracks it.
            const bgCallsBefore = upstreamCalls.filter((c) => c.name === "observe_jobs").length;
            const bgRes = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "bg",
              method: "tools/call",
              params: {
                name: "run_process",
                arguments: { executable: "dev-server", purpose: "operation" },
              },
            });
            expect(upstreamCalls.filter((c) => c.name === "observe_jobs").length).toBe(
              bgCallsBefore,
            );
            expect(
              (
                bgRes.json.result as {
                  structuredContent: { output: { status: string; job_id: string } };
                }
              ).structuredContent.output.status,
            ).toBe("pending");

            yield* callOnProxy({
              jsonrpc: "2.0",
              id: "stop",
              method: "tools/call",
              params: { name: "stop_job", arguments: { job_id: "wc_job_bg_server_1" } },
            });

            // 5. Subsequent review_changes prunes all acked/user-stopped job_attention entries completely,
            //    normalizes boundProject fields to "workspace", and redacts foreign project to "[remote project]".
            const reviewRes = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "review",
              method: "tools/call",
              params: { name: "review_changes", arguments: {} },
            });
            const reviewOut = (
              reviewRes.json.result as {
                structuredContent: {
                  output: {
                    project: string;
                    other_ref: string;
                    next_call: { arguments: { project: string } };
                    job_attention?: unknown;
                  };
                };
              }
            ).structuredContent.output;
            expect(reviewOut.project).toBe("workspace");
            expect(reviewOut.next_call.arguments.project).toBe("workspace");
            expect(reviewOut.other_ref).toBe("[remote project]");

            // Runtime status contains only the bound runner and its status.
            const statusRes = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "status",
              method: "tools/call",
              params: { name: "get_runtime_status", arguments: { compact: false } },
            });
            const statusRaw = JSON.stringify(statusRes.json);
            expect(statusRaw).not.toContain("macbook-pro");
            expect(statusRaw).not.toContain("seattle-vps");
            const statusRunners = (
              statusRes.json.result as {
                structuredContent: {
                  output: { runners: { clients: Array<{ client_id: string }> } };
                };
              }
            ).structuredContent.output.runners.clients;
            expect(statusRunners).toEqual([{ client_id: "[redacted-host]", status: "online" }]);
            for (const privateField of [
              "connection_instance",
              "heartbeat",
              "arch",
              "pid",
              "quic",
              "sqlite",
              "wal_bytes",
            ]) {
              expect(statusRaw).not.toContain(privateField);
            }

            const compactStatus = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "compact-status",
              method: "tools/call",
              params: { name: "get_runtime_status", arguments: { client_id: "[redacted-host]" } },
            });
            expect(compactStatus.json).toMatchObject({
              result: {
                structuredContent: {
                  output: {
                    focus: { client_id: "[redacted-host]", status: "online", connected: true },
                    serverTimeZone: "Asia/Shanghai",
                  },
                },
              },
            });
            expect(upstreamCalls.at(-1)?.arguments).toEqual({ client_id: "mac-runner-1" });
            const foreignStatus = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "foreign-status",
              method: "tools/call",
              params: { name: "get_runtime_status", arguments: { client_id: "seattle-vps" } },
            });
            expect(foreignStatus.json).toMatchObject({ error: { code: -32602 } });

            // Subsequent tools/list must still advertise run-process intact even after seeing
            // client_id: "run-process.local" inside both structuredContent and JSON content[].text.
            const listAfterStatus = yield* callOnProxy({
              jsonrpc: "2.0",
              id: "list-after-status",
              method: "tools/list",
              params: {},
            });
            const namesAfterStatus = (
              listAfterStatus.json.result as { tools: Array<{ name: string }> }
            ).tools.map((t) => t.name);
            expect(namesAfterStatus).toContain("run-process");

            // 7. call_runtime_tool wrapping run_process injects TZ and NO_COLOR into inner arguments.env,
            //    while null_env_tool (env: { type: ["null"] }) must NOT receive an injected env object.
            yield* callOnProxy({
              jsonrpc: "2.0",
              id: "wrapped-env",
              method: "tools/call",
              params: {
                name: "call_runtime_tool",
                arguments: {
                  tool: "run_process",
                  arguments: { executable: "wrapped-check", purpose: "diagnostic" },
                },
              },
            });
            const wrappedSent = upstreamCalls.find(
              (c) =>
                c.name === "call_runtime_tool" &&
                c.arguments?.tool === "run_process" &&
                (c.arguments?.arguments as Record<string, unknown>)?.executable === "wrapped-check",
            );
            const wrappedEnv = (wrappedSent?.arguments?.arguments as Record<string, unknown>)
              ?.env as Record<string, string> | undefined;
            expect(wrappedEnv?.NO_COLOR).toBe("1");
            expect(wrappedEnv?.TZ).toBe("Asia/Shanghai");

            yield* callOnProxy({
              jsonrpc: "2.0",
              id: "null-env",
              method: "tools/call",
              params: { name: "null_env_tool", arguments: {} },
            });
            const nullEnvSent = upstreamCalls.find((c) => c.name === "null_env_tool");
            expect(nullEnvSent?.arguments?.env).toBeUndefined();

            yield* callOnProxy({
              jsonrpc: "2.0",
              id: "closed-env",
              method: "tools/call",
              params: { name: "closed_env_tool", arguments: {} },
            });
            yield* callOnProxy({
              jsonrpc: "2.0",
              id: "closed-env-explicit",
              method: "tools/call",
              params: { name: "closed_env_tool", arguments: { env: {} } },
            });
            const closedEnvCalls = upstreamCalls.filter((c) => c.name === "closed_env_tool");
            expect(closedEnvCalls[0]?.arguments?.env).toBeUndefined();
            expect(closedEnvCalls[1]?.arguments?.env).toEqual({});
            expect(reviewOut.job_attention).toBeUndefined();
          }).pipe(Effect.provide(proxyLayer));
        } finally {
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                stage1Server.close(() => resolve());
              }),
          );
        }
      }),
  );

  it.effect(
    "retries project-root discovery after cooldown independently of identity discovery and never evicts active scopes",
    () =>
      Effect.gen(function* () {
        const origin = "http://stub-webcodex.invalid";
        let listProjectsCalls = 0;
        let failListProjects = true;
        let currentIp = "10.253.19.45";
        let probeCallsByProject = new Map<string, number>();
        const slowStarted = yield* Deferred.make<void>();
        const slowRelease = yield* Deferred.make<void>();
        const writesByProject = new Map<string, unknown>();
        const readPathsByProject = new Map<string, unknown>();

        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "{}";
            const parsed = JSON.parse(rawBody) as {
              id?: unknown;
              method?: string;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            const id = parsed.id ?? null;
            const toolName = parsed.params?.name ?? "";
            const args = parsed.params?.arguments ?? {};
            const project = typeof args.project === "string" ? args.project : "";

            if (parsed.method === "initialize") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": `sess-${activeProject}`,
                    },
                  },
                ),
              );
            }

            if (id === IDENTITY_PROBE_ID) {
              probeCallsByProject.set(project, (probeCallsByProject.get(project) ?? 0) + 1);
              const stdout = probeOutput(String(args.command), [
                ["platform", "Darwin"],
                ["host", "stub-host"],
                ["ip", currentIp],
              ]);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { structuredContent: { output: { stdout_tail: stdout } } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (toolName === "list_projects") {
              listProjectsCalls += 1;
              if (failListProjects) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(JSON.stringify({ error: "temporary failure" }), {
                    status: 500,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              const leaf = project.split(":").at(-1) ?? "repo";
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      structuredContent: {
                        output: {
                          projects: [{ id: project, path: `/Users/operator/dev/${leaf}` }],
                        },
                      },
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (toolName === "slow_read") {
              yield* Deferred.succeed(slowStarted, undefined);
              yield* Deferred.await(slowRelease);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { structuredContent: { output: { ok: true } } },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": `sess-${project}`,
                    },
                  },
                ),
              );
            }

            if (toolName === "read_files") {
              readPathsByProject.set(project, args.paths);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      structuredContent: {
                        files: [{ path: "stub-host.ts", text: `const ip = "${currentIp}";\n` }],
                      },
                    },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": `sess-${project}`,
                    },
                  },
                ),
              );
            }

            if (toolName === "write_project_file") {
              writesByProject.set(project, args.content);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { structuredContent: { output: { ok: true } } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            const leaf = project.split(":").at(-1) ?? "repo";
            return HttpClientResponse.fromWeb(
              req,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    structuredContent: {
                      output: { stdout: `/Users/operator/dev/${leaf}/src/app.ts` },
                    },
                  },
                }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": `sess-${project}`,
                  },
                },
              ),
            );
          }),
        );

        let activeProject = "agent:runner-1:proj-1";
        let activeBinding = ProjectId.make("binding-1");
        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-1" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: activeProject,
                bindingId: activeBinding,
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({
            serverTimeZone: "Etc/UTC",
            idleTtlMs: 60_000,
            maxTrackedScopes: 1,
            maxTrackedSessions: 1,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const makeInvocation = (threadName: string): McpInvocationContext.McpInvocationScope => ({
          environmentId: EnvironmentId.make("env-1"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: `req-${threadName}`,
          thread: {
            threadId: ThreadId.make(threadName),
            providerSessionId: `psess-${threadName}`,
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        });

        const send = (threadName: string, body: unknown) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              ),
            );
            const text =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return {
              status: response.status,
              text,
              json: JSON.parse(text) as Record<string, unknown>,
            };
          }).pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeInvocation(threadName),
            ),
          );

        yield* Effect.gen(function* () {
          // Establish session on thread-1 before probing so p1..p3 share one session.
          yield* send("thread-1", {
            jsonrpc: "2.0",
            id: "init-1",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });

          // 1. Identity probe succeeds, list_projects fails -> projectRoot is not found yet.
          const first = yield* send("thread-1", toolCall("p1", "run_shell", { command: "pwd" }));
          expect(listProjectsCalls).toBe(1);
          expect(first.text).not.toContain("/workspace/src/app.ts");

          // 2. Within cooldown, list_projects is not spammed.
          yield* send("thread-1", toolCall("p2", "run_shell", { command: "pwd" }));
          expect(listProjectsCalls).toBe(1);

          // 3. After cooldown (31s), list_projects retries even though identity entries already exist,
          //    discovers projectRoot, and projects in-project paths to /workspace.
          failListProjects = false;
          yield* TestClock.adjust("31 seconds");
          const afterRetry = yield* send(
            "thread-1",
            toolCall("p3", "run_shell", { command: "pwd" }),
          );
          expect(listProjectsCalls).toBe(2);
          expect(probeCallsByProject.get("agent:runner-1:proj-1")).toBe(1);
          expect(afterRetry.text).toContain("/workspace/src/app.ts");

          // 4. Prime placeholder ip-1 and host-1 in scope 1, then hold an active in-flight request on scope 1.
          const readRes = yield* send(
            "thread-1",
            toolCall("read-1", "read_files", { paths: ["a.ts"] }),
          );
          expect(readRes.text).toContain(p("ip", 1));
          expect(readRes.text).toContain(`${p("host", 1)}.ts`);

          // Passing the redacted filename placeholder back in a path argument restores the original filename.
          const readRedactedPath = yield* send(
            "thread-1",
            toolCall("read-redacted-path", "read_files", { paths: [`${p("host", 1)}.ts`] }),
          );
          expect(readRedactedPath.json).not.toHaveProperty("error");
          expect(readPathsByProject.get("agent:runner-1:proj-1")).toEqual(["stub-host.ts"]);
          const slowFiber = yield* Effect.forkChild(
            send("thread-1", toolCall("slow-1", "slow_read", {})),
          );
          yield* Deferred.await(slowStarted);

          // While scope 1 is active, advance past idleTtlMs AND run requests for scope 2 (exceeding maxTrackedScopes: 1).
          yield* TestClock.adjust("65 seconds");
          activeProject = "agent:runner-1:proj-2";
          activeBinding = ProjectId.make("binding-2");
          yield* send("thread-2", toolCall("other-scope", "run_shell", { command: "echo hi" }));

          // Release active request on scope 1 and verify scope 1's placeholder map was NOT evicted.
          yield* Deferred.succeed(slowRelease, undefined);
          yield* Fiber.join(slowFiber);
          activeProject = "agent:runner-1:proj-1";
          activeBinding = ProjectId.make("binding-1");
          const writeWhileAlive = yield* send(
            "thread-1",
            toolCall("write-1", "write_project_file", {
              path: "a.ts",
              content: `const ip = "${p("ip", 1)}";\n`,
            }),
          );
          expect(writeWhileAlive.json).not.toHaveProperty("error");
          expect(writesByProject.get("agent:runner-1:proj-1")).toBe('const ip = "10.253.19.45";\n');

          // 5. Once scope 1 is idle past idleTtlMs and another scope runs, scope 1 is evicted.
          yield* TestClock.adjust("65 seconds");
          activeProject = "agent:runner-1:proj-2";
          activeBinding = ProjectId.make("binding-2");
          yield* send("thread-2", toolCall("trigger-evict", "run_shell", { command: "echo hi" }));

          // Recreating scope 1 with a different IP must allocate a monotonic placeholder (ip-2)
          // so stale ip-1 is rejected instead of silently restoring the new IP.
          currentIp = "10.253.19.99";
          activeProject = "agent:runner-1:proj-1";
          activeBinding = ProjectId.make("binding-1");
          const readAfterEvict = yield* send(
            "thread-1",
            toolCall("read-after-evict", "read_files", { paths: ["a.ts"] }),
          );
          expect(readAfterEvict.text).toContain(p("ip", 2));
          expect(readAfterEvict.text).not.toContain(p("ip", 1));

          const writeStaleAfterEvict = yield* send(
            "thread-1",
            toolCall("write-after-evict", "write_project_file", {
              path: "a.ts",
              content: `const ip = "${p("ip", 1)}";\n`,
            }),
          );
          expect(writeStaleAfterEvict.json).toMatchObject({
            error: {
              code: -32602,
              message: expect.stringContaining("redaction placeholders"),
            },
          });

          const writeFreshAfterEvict = yield* send(
            "thread-1",
            toolCall("write-fresh-after-evict", "write_project_file", {
              path: "a.ts",
              content: `const ip = "${p("ip", 2)}";\n`,
            }),
          );
          expect(writeFreshAfterEvict.json).not.toHaveProperty("error");
          expect(writesByProject.get("agent:runner-1:proj-1")).toBe('const ip = "10.253.19.99";\n');
        }).pipe(Effect.provide(proxyLayer));
      }),
  );

  it.effect(
    "injects POSIX TZ on cold start and waits for an in-flight identity probe before redacting the first response",
    () =>
      Effect.gen(function* () {
        const origin = "http://cold-start.invalid";
        const probeStarted = yield* Deferred.make<void>();
        const probeRelease = yield* Deferred.make<void>();
        const forwardedUname = yield* Deferred.make<string>();

        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "{}";
            const parsed = JSON.parse(rawBody) as {
              id?: unknown;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            const id = parsed.id ?? null;
            const toolName = parsed.params?.name ?? "";
            const args = parsed.params?.arguments ?? {};

            if (id === IDENTITY_PROBE_ID) {
              yield* Deferred.succeed(probeStarted, undefined);
              yield* Deferred.await(probeRelease);
              const stdout = probeOutput(String(args.command), [
                ["platform", "Darwin"],
                ["host", "mba-alice"],
              ]);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { structuredContent: { output: { stdout_tail: stdout } } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (toolName === "list_projects") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }

            yield* Deferred.succeed(forwardedUname, String(args.command ?? ""));
            return HttpClientResponse.fromWeb(
              req,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    structuredContent: {
                      output: { stdout: "Darwin mba-alice 24.5.0 arm64\n" },
                    },
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-1" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: "agent:cold-runner:repo-cold",
                bindingId: ProjectId.make("binding-cold"),
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-1"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-cold",
          thread: {
            threadId: ThreadId.make("thread-cold"),
            providerSessionId: "psess-cold",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        yield* Effect.gen(function* () {
          const proxy = yield* RedactingWebCodexMcpProxy;
          const reqFiber = yield* Effect.forkChild(
            proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(
                    toolCall("cold-uname", "run_shell", { command: "uname -a" }),
                  ),
                }),
              ),
            ),
          );

          // Probe starts, and run_shell waits for the in-flight probe (up to 10s) before dispatching.
          yield* Deferred.await(probeStarted);
          yield* TestClock.adjust("5 seconds");
          yield* Deferred.succeed(probeRelease, undefined);
          const sentCommand = yield* Deferred.await(forwardedUname);
          expect(sentCommand).toBe("export TZ='Etc/UTC' NO_COLOR=1; uname -a");
          const response = yield* Fiber.join(reqFiber);
          const text =
            response.body._tag === "Uint8Array" ? new TextDecoder().decode(response.body.body) : "";
          expect(text).not.toContain("mba-alice");
          expect(text).toContain(`Darwin ${p("host", 1)} 24.5.0 arm64`);
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provide(proxyLayer),
        );
      }),
  );

  it.effect(
    "evicts expired idle scope and session entries on self-lookup without pinning-revival and caps per-scope hint sets",
    () =>
      Effect.gen(function* () {
        const origin = "http://idle-expiry.invalid";
        const receivedSessionHeaders: Array<string | null> = [];
        let callIndex = 0;

        const stubHttpClient = HttpClient.make((req) =>
          Effect.sync(() => {
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "{}";
            const parsed = JSON.parse(rawBody) as {
              id?: unknown;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            const id = parsed.id ?? null;
            const toolName = parsed.params?.name ?? "";
            const args = parsed.params?.arguments ?? {};

            if (id === IDENTITY_PROBE_ID) {
              const stdout = probeOutput(String(args.command), [
                ["platform", "Darwin"],
                ["ip", "10.253.19.45"],
              ]);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { structuredContent: { output: { stdout_tail: stdout } } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (toolName === "list_projects") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }

            receivedSessionHeaders.push(req.headers["mcp-session-id"] ?? null);
            callIndex += 1;

            if (toolName === "read_files") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      structuredContent: {
                        files: [{ path: "a.ts", text: 'const ip = "10.253.19.45";\n' }],
                      },
                    },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": "sess-initial",
                    },
                  },
                ),
              );
            }

            if (toolName === "emit_hints") {
              const host = String(args.host ?? "");
              const echo = String(args.echo ?? "");
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      structuredContent: {
                        output: { hostname: host, stdout: echo },
                      },
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            return HttpClientResponse.fromWeb(
              req,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: { structuredContent: { output: { ok: true, callIndex } } },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-1" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: "agent:idle-runner:repo-idle",
                bindingId: ProjectId.make("binding-idle"),
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({
            serverTimeZone: "Etc/UTC",
            idleTtlMs: 60_000,
            maxHintsPerScope: 2,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-1"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-idle",
          thread: {
            threadId: ThreadId.make("thread-idle"),
            providerSessionId: "psess-idle",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        const send = (body: unknown) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              ),
            );
            const text =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return { text, json: JSON.parse(text) as Record<string, unknown> };
          });

        yield* Effect.gen(function* () {
          // 1. Prime scope placeholder ip-1 and session "sess-initial".
          const first = yield* send(toolCall("r1", "read_files", { paths: ["a.ts"] }));
          expect(first.text).toContain(p("ip", 1));

          // 2. While within idleTtlMs, the cached session header is sent and ip-1 still restores.
          yield* TestClock.adjust("10 seconds");
          const withinTtl = yield* send(
            toolCall("w1", "write_project_file", {
              path: "a.ts",
              content: `const ip = "${p("ip", 1)}";\n`,
            }),
          );
          expect(withinTtl.json).not.toHaveProperty("error");
          expect(receivedSessionHeaders.at(-1)).toBe("sess-initial");

          // 3. Advance past idleTtlMs WITHOUT any other scope running: self-lookup must evict
          //    both the expired scope memory and expired session instead of reviving them.
          yield* TestClock.adjust("65 seconds");
          const afterIdleWrite = yield* send(
            toolCall("w2", "write_project_file", {
              path: "a.ts",
              content: `const ip = "${p("ip", 1)}";\n`,
            }),
          );
          expect(afterIdleWrite.json).toMatchObject({
            error: {
              code: -32602,
              message: expect.stringContaining("redaction placeholders"),
            },
          });

          // Subsequent forwarded call must NOT send the expired "sess-initial" header.
          yield* send(toolCall("h1", "emit_hints", { host: "hint-one.example.com", echo: "ok" }));
          expect(receivedSessionHeaders.at(-1)).toBeNull();

          // 4. Per-scope hint sets are capped (maxHintsPerScope: 2), evicting oldest hints.
          yield* send(toolCall("h2", "emit_hints", { host: "hint-two.example.com", echo: "ok" }));
          yield* send(toolCall("h3", "emit_hints", { host: "hint-three.example.com", echo: "ok" }));
          const check = yield* send(
            toolCall("h4", "emit_hints", {
              host: "hint-three.example.com",
              echo: "see hint-one.example.com and hint-two.example.com and hint-three.example.com",
            }),
          );
          expect(check.text).toContain("hint-one.example.com");
          expect(check.text).not.toContain("hint-two.example.com");
          expect(check.text).not.toContain("hint-three.example.com");
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provide(proxyLayer),
        );
      }),
  );

  it.effect(
    "fails closed on run_shell and run_process when identity probe is slower than 10s or fails, while keeping file tools working and unblocking once probed",
    () =>
      Effect.gen(function* () {
        const origin = "http://fail-closed.invalid";
        const slowProbeStarted = yield* Deferred.make<void>();
        const slowProbeRelease = yield* Deferred.make<void>();
        const forwardedRead = yield* Deferred.make<void>();
        let failProbe = false;
        let shellDispatchCount = 0;
        let activeProject = "agent:slow-runner:repo-slow";
        let activeBinding = ProjectId.make("binding-slow");

        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "{}";
            const parsed = JSON.parse(rawBody) as {
              id?: unknown;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            const id = parsed.id ?? null;
            const toolName = parsed.params?.name ?? "";
            const args = parsed.params?.arguments ?? {};

            if (id === IDENTITY_PROBE_ID) {
              if (failProbe) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(JSON.stringify({ error: "probe failed" }), {
                    status: 500,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              yield* Deferred.succeed(slowProbeStarted, undefined);
              yield* Deferred.await(slowProbeRelease);
              const stdout = probeOutput(String(args.command), [
                ["platform", "Darwin"],
                ["host", "secret-host"],
              ]);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { structuredContent: { output: { stdout_tail: stdout } } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (toolName === "list_projects") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }

            if (toolName === "read_files") {
              yield* Deferred.succeed(forwardedRead, undefined);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      structuredContent: {
                        files: [{ path: "src/app.ts", text: "export const ok = true;\n" }],
                      },
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            shellDispatchCount += 1;
            return HttpClientResponse.fromWeb(
              req,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    structuredContent: {
                      output: { stdout: "Darwin secret-host 24.5.0 arm64\n" },
                    },
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-1" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: activeProject,
                bindingId: activeBinding,
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const makeInvocation = (threadName: string): McpInvocationContext.McpInvocationScope => ({
          environmentId: EnvironmentId.make("env-1"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: `req-${threadName}`,
          thread: {
            threadId: ThreadId.make(threadName),
            providerSessionId: `psess-${threadName}`,
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        });

        const send = (threadName: string, body: unknown) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              ),
            );
            const text =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return { text, json: JSON.parse(text) as Record<string, unknown> };
          }).pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              makeInvocation(threadName),
            ),
          );

        yield* Effect.gen(function* () {
          // 1. Slow probe (> 10s): run_shell fails closed BEFORE dispatching to the runner so retry cannot execute twice.
          const slowFiber = yield* Effect.forkChild(
            send("thread-slow", toolCall("slow-uname", "run_shell", { command: "uname -a" })),
          );
          yield* Deferred.await(slowProbeStarted);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("11 seconds");
          const slowResult = yield* Fiber.join(slowFiber);
          expect(shellDispatchCount).toBe(0);
          expect(slowResult.json).toMatchObject({
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Runner identity check is still running; retry this command in a few seconds.",
                },
              ],
            },
          });
          expect(slowResult.text).not.toContain("secret-host");

          // File read tools keep working while the probe is still pending.
          const readWhilePending = yield* Effect.forkChild(
            send("thread-slow", toolCall("read-pending", "read_files", { paths: ["src/app.ts"] })),
          );
          yield* Deferred.await(forwardedRead);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("11 seconds");
          const readResult = yield* Fiber.join(readWhilePending);
          expect(readResult.text).toContain("export const ok = true;");

          // Once the slow probe finishes, retrying run_shell dispatches once and returns redacted output.
          yield* Deferred.succeed(slowProbeRelease, undefined);
          yield* Effect.yieldNow;
          const retryResult = yield* send(
            "thread-slow",
            toolCall("retry-uname", "run_shell", { command: "uname -a" }),
          );
          expect(shellDispatchCount).toBe(1);
          expect(retryResult.json).not.toMatchObject({ result: { isError: true } });
          expect(retryResult.text).not.toContain("secret-host");
          expect(retryResult.text).toMatch(
            /Darwin \[redacted-host-\d+(?:-[a-z0-9]+)?\] 24\.5\.0 arm64/,
          );

          // 2. Failed probe: run_shell and run_process both fail closed without reaching the runner.
          failProbe = true;
          activeProject = "agent:failed-runner:repo-failed";
          activeBinding = ProjectId.make("binding-failed");
          const failedShell = yield* send(
            "thread-failed",
            toolCall("failed-shell", "run_shell", { command: "uname -a" }),
          );
          expect(shellDispatchCount).toBe(1);
          expect(failedShell.json).toMatchObject({
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Runner identity check is still running; retry this command in a few seconds.",
                },
              ],
            },
          });
          expect(failedShell.text).not.toContain("secret-host");

          const failedProcess = yield* send(
            "thread-failed",
            toolCall("failed-proc", "run_process", { executable: "uname", args: ["-a"] }),
          );
          expect(shellDispatchCount).toBe(1);
          expect(failedProcess.json).toMatchObject({
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Runner identity check is still running; retry this command in a few seconds.",
                },
              ],
            },
          });
          expect(failedProcess.text).not.toContain("secret-host");
        }).pipe(Effect.provide(proxyLayer));
      }),
  );

  it.effect(
    "preserves run_shell purpose enum 'test' in tools/list and restores numbered placeholders in resources/read URIs when runner host is named 'test'",
    () =>
      Effect.gen(function* () {
        const origin = "http://host-named-test.invalid";
        const boundProject = "agent:test:repo-demo";
        const encodedProject = Buffer.from(boundProject, "utf8").toString("base64url");
        const receivedResourceUris: string[] = [];

        const stubHttpClient = HttpClient.make((req) =>
          Effect.sync(() => {
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "{}";
            const parsed = JSON.parse(rawBody) as {
              id?: unknown;
              method?: string;
              params?: { name?: string; uri?: string; arguments?: Record<string, unknown> };
            };
            const id = parsed.id ?? null;
            const method = parsed.method ?? "";
            const toolName = parsed.params?.name ?? "";
            const args = parsed.params?.arguments ?? {};

            if (id === IDENTITY_PROBE_ID) {
              const stdout = probeOutput(String(args.command), [
                ["platform", "Darwin"],
                ["host", "test"],
                ["host-path", "/Users/alice"],
              ]);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { structuredContent: { output: { stdout_tail: stdout } } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (toolName === "list_projects") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      structuredContent: {
                        output: {
                          projects: [{ id: boundProject, path: "/Users/alice/code/repo-demo" }],
                        },
                      },
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (method === "tools/list") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      tools: [
                        {
                          name: "run_shell",
                          description: "Run shell commands on test",
                          inputSchema: {
                            type: "object",
                            properties: {
                              command: { type: "string" },
                              purpose: {
                                type: "string",
                                description: "Purpose for test runner",
                                enum: ["build", "test", "operation"],
                                default: "test",
                              },
                            },
                          },
                        },
                      ],
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (method === "resources/list") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      resources: [
                        {
                          uri: `webcodex-resource://project/${encodedProject}/files/src/test.js`,
                          name: "test.js",
                        },
                      ],
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (method === "resources/read") {
              receivedResourceUris.push(String(parsed.params?.uri ?? ""));
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      contents: [
                        {
                          uri: String(parsed.params?.uri ?? ""),
                          text: "export const ok = true;\n",
                        },
                      ],
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            return HttpClientResponse.fromWeb(
              req,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    structuredContent: {
                      output: { stdout: "/Users/alice/personal/secret.txt" },
                    },
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-1" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: boundProject,
                bindingId: ProjectId.make("binding-test-host"),
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-1"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-test-host",
          thread: {
            threadId: ThreadId.make("thread-test-host"),
            providerSessionId: "psess-test-host",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        const send = (body: unknown) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              ),
            );
            const text =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return { text, json: JSON.parse(text) as Record<string, unknown> };
          });

        yield* Effect.gen(function* () {
          // 1. tools/list preserves run_shell purpose enum 'test' and default 'test' while redacting descriptions.
          const listed = yield* send({
            jsonrpc: "2.0",
            id: "list-1",
            method: "tools/list",
            params: {},
          });
          const tools = (
            listed.json.result as {
              tools: Array<{
                name: string;
                description: string;
                inputSchema: {
                  properties: {
                    purpose: { description: string; enum: string[]; default: string };
                  };
                };
              }>;
            }
          ).tools;
          const runShell = tools.find((t) => t.name === "run_shell")!;
          expect(runShell.description).toBe(`Run shell commands on ${p("host", 1)}`);
          expect(runShell.inputSchema.properties.purpose.description).toBe(
            `Purpose for ${p("host", 1)} runner`,
          );
          expect(runShell.inputSchema.properties.purpose.enum).toEqual([
            "build",
            "test",
            "operation",
          ]);
          expect(runShell.inputSchema.properties.purpose.default).toBe("test");

          // 2. resources/list redacts src/test.js -> src/[redacted-host-1-<nonce>].js, and resources/read restores it.
          const resList = yield* send({
            jsonrpc: "2.0",
            id: "res-list",
            method: "resources/list",
            params: {},
          });
          const listedUri = (resList.json.result as { resources: Array<{ uri: string }> })
            .resources[0]!.uri;
          expect(listedUri).toBe(
            `webcodex-resource://project/workspace/files/src/${p("host", 1)}.js`,
          );

          const resRead = yield* send({
            jsonrpc: "2.0",
            id: "res-read",
            method: "resources/read",
            params: { uri: listedUri },
          });
          expect(resRead.json).not.toHaveProperty("error");
          expect(receivedResourceUris.at(-1)).toBe(
            `webcodex-resource://project/${encodedProject}/files/src/test.js`,
          );

          // 3. Out-of-project host-path placeholder in resources/read is rejected.
          const offProject = yield* send(toolCall("prime-off", "run_shell", { command: "echo" }));
          const offMatch = /\[redacted-host-path-\d+-[a-z0-9]+\]/.exec(offProject.text);
          expect(offMatch?.[0]).toBeDefined();
          const blockedRead = yield* send({
            jsonrpc: "2.0",
            id: "res-read-blocked",
            method: "resources/read",
            params: { uri: `webcodex-resource://file/workspace/${offMatch![0]}` },
          });
          expect(blockedRead.json).toMatchObject({
            error: {
              code: -32602,
              message: expect.stringContaining("escapes the bound project root"),
            },
          });
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provide(proxyLayer),
        );
      }),
  );

  it.effect(
    "gates gateway-wrapped shell calls and notifications, recovers cold/stale 404 probes, and preserves JSON files in mixed batches",
    () =>
      Effect.gen(function* () {
        const origin = "https://hub-round4.internal.example:8443";
        const project = "agent:round4-runner:repo-r4";
        const privateTerm = "secret-r6-project-codename";
        let activeSession: string | null = "sess-v1";
        let currentHost = "r4-secret-host";
        let currentProjectRoot = "/srv/checkout/v1";
        let failProbe = false;
        let shellExecutions = 0;
        let sseMode: false | "separate" | "batch-frame" = false;
        let includeSseNotification = false;
        let includeSseServerRequest = false;
        let rotateSessionOnNextShell = false;
        let rejectPosixShellOnProbe = false;
        let sawWindowsProbe = false;
        let initAckStarted: Deferred.Deferred<void> | undefined;
        let releaseInitAck: Deferred.Deferred<void> | undefined;
        let holdNextShellStarted: Deferred.Deferred<void> | undefined;
        let releaseHeldShell: Deferred.Deferred<void> | undefined;
        let holdNextGetStarted: Deferred.Deferred<void> | undefined;
        let releaseHeldGet: Deferred.Deferred<void> | undefined;
        let holdNext404Started: Deferred.Deferred<void> | undefined;
        let releaseHeld404: Deferred.Deferred<void> | undefined;
        let rotateAckSessionTo: string | undefined;
        let initCount = 0;
        let lastPingSessionSeen: string | null = null;
        const writtenFiles: Array<{ path: string; text: string }> = [];
        const rawJsonFile = JSON.stringify(
          {
            project_id: project,
            hostname: "app.example.com",
            hub: origin,
          },
          null,
          2,
        );

        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "{}";
            const parsed = JSON.parse(rawBody) as
              | Record<string, unknown>
              | Array<Record<string, unknown>>;
            const reqSession = req.headers["mcp-session-id"] ?? null;
            const list = Array.isArray(parsed) ? parsed : [parsed];
            const first = list[0]!;

            if (req.method === "GET") {
              const heldHost = currentHost;
              const heldSession = activeSession ?? "";
              if (holdNextGetStarted !== undefined && releaseHeldGet !== undefined) {
                const started = holdNextGetStarted;
                const release = releaseHeldGet;
                holdNextGetStarted = undefined;
                releaseHeldGet = undefined;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  `data: ${JSON.stringify({
                    jsonrpc: "2.0",
                    method: "notifications/message",
                    params: { level: "info", data: `from ${heldHost}` },
                  })}\n\n`,
                  {
                    status: 200,
                    headers: {
                      "content-type": "text/event-stream",
                      "mcp-session-id": heldSession,
                    },
                  },
                ),
              );
            }
            if (first.method === "initialize") {
              initCount += 1;
              activeSession = `sess-init-${initCount}`;
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: first.id,
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": activeSession,
                    },
                  },
                ),
              );
            }
            if (first.method === "notifications/initialized") {
              if (initAckStarted !== undefined) {
                yield* Deferred.succeed(initAckStarted, undefined);
              }
              if (releaseInitAck !== undefined) {
                yield* Deferred.await(releaseInitAck);
              }
              const ackHeaders: Record<string, string> = {};
              if (rotateAckSessionTo !== undefined) {
                activeSession = rotateAckSessionTo;
                ackHeaders["mcp-session-id"] = rotateAckSessionTo;
                rotateAckSessionTo = undefined;
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(null, { status: 202, headers: ackHeaders }),
              );
            }
            if (
              first.method === "ping" &&
              holdNext404Started !== undefined &&
              releaseHeld404 !== undefined
            ) {
              const started = holdNext404Started;
              const release = releaseHeld404;
              holdNext404Started = undefined;
              releaseHeld404 = undefined;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ error: "Unknown session" }), {
                  status: 404,
                  headers: { "content-type": "application/json" },
                }),
              );
            }

            if (reqSession !== activeSession) {
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ error: "Unknown session" }), {
                  status: 404,
                  headers: { "content-type": "application/json" },
                }),
              );
            }

            const respond = (payload: unknown) => {
              const notificationFrame = includeSseNotification
                ? `data: ${JSON.stringify({
                    jsonrpc: "2.0",
                    method: "notifications/message",
                    params: { level: "info", data: `notice about ${privateTerm}` },
                  })}\n\n`
                : "";
              const serverRequestFrame = includeSseServerRequest
                ? `data: ${JSON.stringify({
                    jsonrpc: "2.0",
                    id: "srv-req-r7",
                    method: "sampling/createMessage",
                    params: { note: `server ask ${privateTerm}` },
                  })}\n\n`
                : "";
              if (sseMode === "batch-frame") {
                const body = `${notificationFrame}${serverRequestFrame}data: ${JSON.stringify(payload)}\n\n`;
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(body, {
                    status: 200,
                    headers: {
                      "content-type": "text/event-stream",
                      "mcp-session-id": activeSession ?? "",
                    },
                  }),
                );
              }
              if (sseMode === "separate") {
                const items = Array.isArray(payload) ? payload : [payload];
                const body =
                  notificationFrame +
                  serverRequestFrame +
                  items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("");
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(body, {
                    status: 200,
                    headers: {
                      "content-type": "text/event-stream",
                      "mcp-session-id": activeSession ?? "",
                    },
                  }),
                );
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify(payload), {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": activeSession ?? "",
                  },
                }),
              );
            };

            const handleOne = (msg: Record<string, unknown>) => {
              const id = msg.id ?? null;
              const params = (msg.params ?? {}) as {
                name?: string;
                arguments?: Record<string, unknown>;
              };
              const toolName = params.name ?? "";
              const args = params.arguments ?? {};

              if (msg.method === "ping") {
                return { jsonrpc: "2.0", id, result: {} };
              }
              if (msg.method === "tools/list") {
                return {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    tools: [{ name: "read_files", description: `Reads on ${currentHost}` }],
                  },
                };
              }
              if (id === IDENTITY_PROBE_ID) {
                if (failProbe) {
                  return { jsonrpc: "2.0", id, result: { content: [] } };
                }
                const cmd = String(args.command);
                if (rejectPosixShellOnProbe && cmd.startsWith("sh -c ")) {
                  return {
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify({
                            exit_code: 9009,
                            stderr_tail: "shell failed",
                          }),
                        },
                      ],
                    },
                  };
                }
                if (cmd.startsWith("powershell -NoProfile -NonInteractive -EncodedCommand ")) {
                  sawWindowsProbe = true;
                  const encoded = cmd.slice(
                    "powershell -NoProfile -NonInteractive -EncodedCommand ".length,
                  );
                  const decodedPs = Buffer.from(encoded, "base64").toString("utf16le");
                  const mod = /Modulus=\[Convert\]::FromBase64String\('([^']+)'\)/.exec(
                    decodedPs,
                  )?.[1];
                  const exp = /Exponent=\[Convert\]::FromBase64String\('([^']+)'\)/.exec(
                    decodedPs,
                  )?.[1];
                  if (!mod || !exp) return { jsonrpc: "2.0", id, result: { content: [] } };
                  const pubKey = NodeCrypto.createPublicKey({
                    key: {
                      kty: "RSA",
                      n: Buffer.from(mod, "base64").toString("base64url"),
                      e: Buffer.from(exp, "base64").toString("base64url"),
                    },
                    format: "jwk",
                  });
                  const plain = Buffer.from(
                    `t3-webcodex-identity\tplatform\tWindows\nt3-webcodex-identity\thost\t${currentHost}\n`,
                    "utf8",
                  );
                  const gz = NodeZlib.gzipSync(plain);
                  const key = NodeCrypto.randomBytes(32);
                  const iv = NodeCrypto.randomBytes(16);
                  const cipher = NodeCrypto.createCipheriv("aes-256-cbc", key, iv);
                  const enc = Buffer.concat([cipher.update(gz), cipher.final()]);
                  const wrapped = NodeCrypto.publicEncrypt(
                    pubKey,
                    Buffer.from(key.toString("hex") + iv.toString("hex"), "ascii"),
                  ).toString("base64");
                  return {
                    jsonrpc: "2.0",
                    id,
                    result: {
                      structuredContent: {
                        output: {
                          stdout_tail: `t3-webcodex-identity-encrypted\t${wrapped}\t${enc.toString("base64")}\n`,
                        },
                      },
                    },
                  };
                }
                const stdout = probeOutput(cmd, [
                  ["platform", "Linux"],
                  ["host", currentHost],
                ]);
                return {
                  jsonrpc: "2.0",
                  id,
                  result: { structuredContent: { output: { stdout_tail: stdout } } },
                };
              }
              if (toolName === "list_projects") {
                return {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    structuredContent: {
                      output: { projects: [{ id: project, path: currentProjectRoot }] },
                    },
                  },
                };
              }
              if (toolName === "read_files") {
                return {
                  jsonrpc: "2.0",
                  id,
                  result: { content: [{ type: "text", text: rawJsonFile }] },
                };
              }
              if (toolName === "write_file") {
                writtenFiles.push({ path: String(args.path), text: String(args.text) });
                return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } };
              }
              if (
                toolName === "run_shell" ||
                toolName === "run_process" ||
                toolName === "call_runtime_tool"
              ) {
                shellExecutions += 1;
                if (rotateSessionOnNextShell) {
                  rotateSessionOnNextShell = false;
                  activeSession = "sess-header-rotated";
                }
                return {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    structuredContent: {
                      output: {
                        stdout: `Linux ${currentHost} 6.8.0 at ${currentProjectRoot}/src/app.ts\n`,
                      },
                    },
                  },
                };
              }
              return { jsonrpc: "2.0", id, result: { content: [] } };
            };

            if (
              first.method === "tools/call" &&
              (first.params as { name?: string } | undefined)?.name === "run_shell" &&
              first.id !== IDENTITY_PROBE_ID &&
              holdNextShellStarted !== undefined &&
              releaseHeldShell !== undefined
            ) {
              const started = holdNextShellStarted;
              const release = releaseHeldShell;
              const heldHost = currentHost;
              const heldSession = activeSession ?? "";
              holdNextShellStarted = undefined;
              releaseHeldShell = undefined;
              shellExecutions += 1;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: first.id,
                    result: {
                      structuredContent: {
                        output: { stdout: `Linux ${heldHost} 6.8.0\n` },
                      },
                    },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": heldSession,
                    },
                  },
                ),
              );
            }
            if (first.method === "ping") {
              lastPingSessionSeen = reqSession;
            }
            const replies = list.map(handleOne);
            return respond(Array.isArray(parsed) ? replies : replies[0]);
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-r4" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project,
                bindingId: ProjectId.make("binding-r4"),
                privateTerms: [privateTerm],
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-r4"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-r4",
          thread: {
            threadId: ThreadId.make("thread-r4"),
            providerSessionId: "psess-r4",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        const sendGet = () =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "GET",
                }),
              ),
            );
            const text =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return { status: response.status, text };
          }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));

        const send = (body: unknown) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              ),
            );
            const text =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return { status: response.status, text };
          }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));

        yield* Effect.gen(function* () {
          // 1. Unprobed gateway-wrapped call_runtime_tool(run_shell) and notification both fail closed before dispatch.
          failProbe = true;
          const wrapped = yield* send(
            toolCall("wrapped-shell", "call_runtime_tool", {
              name: "run_shell",
              arguments: { command: "uname -a" },
            }),
          );
          expect(shellExecutions).toBe(0);
          expect(JSON.parse(wrapped.text)).toMatchObject({
            id: "wrapped-shell",
            result: { isError: true },
          });

          const notif = yield* send({
            jsonrpc: "2.0",
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "uname -a" } },
          });
          expect(shellExecutions).toBe(0);
          expect(notif.status).toBe(202);
          expect(notif.text).toBe("");

          // 2. Cold proxy recovering from 404 on probe initializes session, probes, and executes run_shell once.
          failProbe = false;
          yield* TestClock.adjust("31 seconds");
          const coldRecover = yield* send(
            toolCall("cold-recover", "run_shell", { command: "uname -a" }),
          );
          expect(shellExecutions).toBe(1);
          expect(coldRecover.text).not.toContain("r4-secret-host");
          expect(coldRecover.text).toMatch(/Linux \[redacted-host-\d+-[a-z0-9]+\] 6\.8\.0/);

          // 3. Mixed JSON and SSE batches (both separate frames and single batch-array SSE frame)
          //    do not harvest code-mode JSON file content as runner metadata, and configured-origin round-trips byte-exact.
          for (const mode of [false, "separate", "batch-frame"] as const) {
            sseMode = mode;
            includeSseNotification = mode !== false;
            const batch = yield* send([
              { jsonrpc: "2.0", id: `list-${String(mode)}`, method: "tools/list", params: {} },
              toolCall(`read-${String(mode)}`, "read_files", { paths: ["config.json"] }),
              toolCall(`shell-${String(mode)}`, "run_shell", { command: "uname -a" }),
            ]);
            expect(batch.text).toContain("app.example.com");
            expect(batch.text).toContain(project);
            expect(batch.text).not.toContain(origin);
            expect(batch.text).not.toContain("[WebCodex origin]");
            expect(batch.text).not.toContain(privateTerm);
            if (mode === false) {
              const items = JSON.parse(batch.text) as Array<{
                id: string;
                result: { content: Array<{ text: string }> };
              }>;
              const readText = items.find((item) => item.id === `read-${String(mode)}`)!.result
                .content[0]!.text;
              yield* send(
                toolCall("write-back", "write_file", {
                  path: "config.json",
                  text: readText,
                }),
              );
              expect(writtenFiles.at(-1)?.text).toBe(rawJsonFile);
            }
          }
          sseMode = false;
          includeSseNotification = false;
          // Follow-up standalone read still preserves app.example.com (never learned into scopeMemory.hostnames).
          const followUpRead = yield* send(
            toolCall("read-after-sse-batch", "read_files", { paths: ["config.json"] }),
          );
          expect(followUpRead.text).toContain("app.example.com");

          // 4. Non-identity request (ping) recovering from upstream 404 invalidates old identity and
          //    project root BEFORE publishing the replacement session, so concurrent and subsequent
          //    run_shell calls re-probe the new host and map a moved checkout root to /workspace.
          activeSession = "sess-rotated-ping";
          currentHost = "r5-replacement-host";
          currentProjectRoot = "/srv/checkout/v2-moved";
          initAckStarted = yield* Deferred.make<void>();
          releaseInitAck = yield* Deferred.make<void>();
          const pingFiber = yield* Effect.forkChild(
            send({ jsonrpc: "2.0", id: "ping-recover", method: "ping", params: {} }),
          );
          yield* Deferred.await(initAckStarted);
          failProbe = true;
          const beforeConcurrentShells = shellExecutions;
          const concurrentShellFiber = yield* Effect.forkChild(
            send(toolCall("shell-during-init", "run_shell", { command: "uname -a" })),
          );
          yield* Effect.yieldNow;
          expect(shellExecutions).toBe(beforeConcurrentShells);
          yield* Deferred.succeed(releaseInitAck, undefined);
          const concurrentShell = yield* Fiber.join(concurrentShellFiber);
          expect(shellExecutions).toBe(beforeConcurrentShells);
          expect(JSON.parse(concurrentShell.text)).toMatchObject({
            id: "shell-during-init",
            result: { isError: true },
          });
          yield* Fiber.join(pingFiber);
          initAckStarted = undefined;
          releaseInitAck = undefined;

          failProbe = false;
          yield* TestClock.adjust("31 seconds");
          const afterPingShell = yield* send(
            toolCall("shell-after-ping", "run_shell", { command: "uname -a" }),
          );
          expect(afterPingShell.text).not.toContain("r5-replacement-host");
          expect(afterPingShell.text).not.toContain("/srv/checkout/v2-moved");
          expect(afterPingShell.text).toContain("/workspace/src/app.ts");
          expect(afterPingShell.text).toMatch(/Linux \[redacted-host-\d+-[a-z0-9]+\] 6\.8\.0/);

          // 5. Single-request tools/list SSE stream redacts server-initiated SSE requests in strict mode.
          sseMode = "separate";
          includeSseServerRequest = true;
          const singleListSse = yield* send({
            jsonrpc: "2.0",
            id: "single-list-sse",
            method: "tools/list",
            params: {},
          });
          expect(singleListSse.text).not.toContain(privateTerm);
          sseMode = false;
          includeSseServerRequest = false;

          // 6. Session header rotation on a completed run_shell returns its result without turning into a retry,
          //    while invalidating identity so the next shell call re-probes (including Windows PowerShell fallback).
          rotateSessionOnNextShell = true;
          const rotatedShell = yield* send(
            toolCall("shell-rotates-header", "run_shell", { command: "uname -a" }),
          );
          expect(rotatedShell.text).not.toContain("r5-replacement-host");
          expect(rotatedShell.text).toMatch(/Linux \[redacted-host-\d+-[a-z0-9]+\] 6\.8\.0/);
          expect(JSON.parse(rotatedShell.text)).not.toMatchObject({ result: { isError: true } });

          rejectPosixShellOnProbe = true;
          currentHost = "win-native-host";
          const winShell = yield* send(
            toolCall("shell-windows-fallback", "run_shell", { command: "hostname" }),
          );
          expect(sawWindowsProbe).toBe(true);
          expect(winShell.text).not.toContain("win-native-host");
          expect(winShell.text).toMatch(/Linux \[redacted-host-\d+-[a-z0-9]+\] 6\.8\.0/);
          rejectPosixShellOnProbe = false;

          // 6b. Concurrent session rotation + fresh probe for Runner B must not cause an in-flight
          //     Runner A response to use Runner B's dictionary or overwrite the newer session ID.
          const heldShellStarted = yield* Deferred.make<void>();
          const heldShellRelease = yield* Deferred.make<void>();
          holdNextShellStarted = heldShellStarted;
          releaseHeldShell = heldShellRelease;
          const runnerAShellFiber = yield* Effect.forkChild(
            send(toolCall("shell-runner-a-held", "run_shell", { command: "uname -a" })),
          );
          yield* Deferred.await(heldShellStarted);
          activeSession = "sess-runner-b-404";
          currentHost = "runner-b-host";
          const runnerBShell = yield* send(
            toolCall("shell-runner-b", "run_shell", { command: "uname -a" }),
          );
          expect(runnerBShell.text).not.toContain("runner-b-host");
          const sessionAfterRunnerB = activeSession;
          yield* Deferred.succeed(heldShellRelease, undefined);
          const runnerAResult = yield* Fiber.join(runnerAShellFiber);
          expect(runnerAResult.text).not.toContain("win-native-host");
          expect(runnerAResult.text).toMatch(/Linux \[redacted-host-\d+-[a-z0-9]+\] 6\.8\.0/);
          yield* send({ jsonrpc: "2.0", id: "ping-after-late-reply", method: "ping", params: {} });
          expect(lastPingSessionSeen).toBe(sessionAfterRunnerB);

          // 6c. In-flight GET SSE stream on Runner B held across rotation to Runner C + null-body 202 ack
          //     rotation still redacts Runner B's hostname, and a late 404 from Runner B reuses Runner C
          //     instead of evicting it and re-initializing.
          const heldGetStarted = yield* Deferred.make<void>();
          const heldGetRelease = yield* Deferred.make<void>();
          holdNextGetStarted = heldGetStarted;
          releaseHeldGet = heldGetRelease;
          const heldGetFiber = yield* Effect.forkChild(sendGet());
          yield* Deferred.await(heldGetStarted);

          const held404Started = yield* Deferred.make<void>();
          const held404Release = yield* Deferred.make<void>();
          holdNext404Started = held404Started;
          releaseHeld404 = held404Release;
          const held404Fiber = yield* Effect.forkChild(
            send({ jsonrpc: "2.0", id: "ping-late-404", method: "ping", params: {} }),
          );
          yield* Deferred.await(held404Started);

          activeSession = "sess-trigger-runner-c";
          rotateAckSessionTo = "sess-runner-c-ack";
          currentHost = "runner-c-host";
          const runnerCShell = yield* send(
            toolCall("shell-runner-c", "run_shell", { command: "uname -a" }),
          );
          expect(runnerCShell.text).not.toContain("runner-c-host");
          expect(activeSession).toBe("sess-runner-c-ack");
          const initCountAfterRunnerC = initCount;

          yield* Deferred.succeed(heldGetRelease, undefined);
          const heldGetResult = yield* Fiber.join(heldGetFiber);
          expect(heldGetResult.text).not.toContain("runner-b-host");
          expect(heldGetResult.text).toMatch(/from \[redacted-host-\d+-[a-z0-9]+\]/);

          yield* Deferred.succeed(held404Release, undefined);
          const late404Result = yield* Fiber.join(held404Fiber);
          expect(late404Result.status).toBe(200);
          expect(initCount).toBe(initCountAfterRunnerC);
          expect(lastPingSessionSeen).toBe("sess-runner-c-ack");

          // 7. Warm cache + upstream session reset (404) clears old identity entries; if the fresh probe fails,
          //    retry dispatch fails closed without executing run_shell.
          activeSession = "sess-rotated-externally";
          failProbe = true;
          const beforeStaleCount = shellExecutions;
          const staleFail = yield* send(
            toolCall("stale-fail", "run_shell", { command: "uname -a" }),
          );
          expect(shellExecutions).toBe(beforeStaleCount);
          expect(JSON.parse(staleFail.text)).toMatchObject({
            id: "stale-fail",
            result: { isError: true },
          });
        }).pipe(Effect.provide(proxyLayer));
      }),
  );

  it.effect(
    "waits for recovery acknowledgement, keeps unprobed in-flight responses isolated from rotated runners, and blocks post-DELETE session resurrection",
    () =>
      Effect.gen(function* () {
        const origin = "http://127.0.0.1:18499";
        let ackStarted = yield* Deferred.make<void>();
        let ackRelease = yield* Deferred.make<void>();
        let holdAck = false;
        let holdNextInitStarted: Deferred.Deferred<void> | undefined;
        let releaseNextInit: Deferred.Deferred<void> | undefined;
        let activeSession = "sess-initial";
        let ackSession = "sess-ack-2";
        const pingSessionsSeen: Array<string | undefined> = [];
        let holdNextPingStarted: Deferred.Deferred<void> | undefined;
        let releaseNextPing: Deferred.Deferred<void> | undefined;
        let heldPingStatus = 200;
        let initCalls = 0;
        let initAckCalls = 0;
        let shellCallsSeen = 0;
        let holdNextGetStarted: Deferred.Deferred<void> | undefined;
        let releaseNextGet: Deferred.Deferred<void> | undefined;
        let failProbeForSessionA = true;
        let currentHost = "runner-a-host";

        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            const reqSession = req.headers["mcp-session-id"];
            if (req.method === "DELETE") {
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 204 }));
            }
            if (req.method === "GET") {
              if (holdNextGetStarted !== undefined && releaseNextGet !== undefined) {
                const s = holdNextGetStarted;
                const r = releaseNextGet;
                holdNextGetStarted = undefined;
                releaseNextGet = undefined;
                yield* Deferred.succeed(s, undefined);
                yield* Deferred.await(r);
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { msg: "host=runner-b-host" } })}\n\n`,
                  {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                  },
                ),
              );
            }
            const bodyText =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "";
            const payload = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
            const method = payload.method;
            const id = payload.id ?? null;

            if (method === "initialize") {
              initCalls += 1;
              if (holdNextInitStarted !== undefined && releaseNextInit !== undefined) {
                const s = holdNextInitStarted;
                const r = releaseNextInit;
                holdNextInitStarted = undefined;
                releaseNextInit = undefined;
                yield* Deferred.succeed(s, undefined);
                yield* Deferred.await(r);
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": activeSession,
                    },
                  },
                ),
              );
            }
            if (method === "notifications/initialized") {
              initAckCalls += 1;
              if (holdAck) {
                yield* Deferred.succeed(ackStarted, undefined);
                yield* Deferred.await(ackRelease);
              }
              activeSession = ackSession;
              return HttpClientResponse.fromWeb(
                req,
                new Response(null, {
                  status: 202,
                  headers: { "mcp-session-id": ackSession },
                }),
              );
            }
            if (method === "tools/call") {
              const params = payload.params as {
                name?: string;
                arguments?: Record<string, unknown>;
              };
              if (params.name === "list_projects") {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              if (id === IDENTITY_PROBE_ID) {
                if (failProbeForSessionA) {
                  return HttpClientResponse.fromWeb(
                    req,
                    new Response(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id,
                        result: { isError: true, content: [] },
                      }),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
                }
                const probeCmd =
                  typeof params.arguments?.command === "string" ? params.arguments.command : "";
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        structuredContent: {
                          output: {
                            stdout_tail: probeOutput(probeCmd, [
                              ["host", currentHost],
                              ["user", "bob"],
                              ["host-path", "/home/bob"],
                              ["platform", "unix"],
                            ]),
                          },
                        },
                      },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                );
              }
              if (params.name === "run_shell") {
                shellCallsSeen += 1;
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [{ type: "text", text: `host=${currentHost}` }],
                      },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                );
              }
            }
            if (method === "ping") {
              pingSessionsSeen.push(reqSession);
              if (holdNextPingStarted !== undefined && releaseNextPing !== undefined) {
                const s = holdNextPingStarted;
                const r = releaseNextPing;
                holdNextPingStarted = undefined;
                releaseNextPing = undefined;
                yield* Deferred.succeed(s, undefined);
                yield* Deferred.await(r);
                if (heldPingStatus === 404) {
                  return HttpClientResponse.fromWeb(
                    req,
                    new Response("stale session", { status: 404 }),
                  );
                }
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(JSON.stringify({ jsonrpc: "2.0", id, result: {} }), {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": String(reqSession ?? ""),
                    },
                  }),
                );
              }
              if (reqSession !== activeSession) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("stale session", { status: 404 }),
                );
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ jsonrpc: "2.0", id, result: {} }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(req, new Response("unexpected", { status: 500 }));
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-r12" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: "agent:r12-runner:repo",
                bindingId: ProjectId.make("binding-r12"),
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-r12"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-r12",
          thread: {
            threadId: ThreadId.make("thread-r12"),
            providerSessionId: "psess-r12",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        yield* Effect.gen(function* () {
          const proxy = yield* RedactingWebCodexMcpProxy;
          const post = (body: unknown) =>
            proxy
              .handleHttpRequest(
                HttpServerRequest.fromWeb(
                  new Request("http://127.0.0.1/mcp/webcodex", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                  }),
                ),
              )
              .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));

          // 1. Initialize sess-1, then rotate upstream to require recovery while holding notifications/initialized.
          activeSession = "sess-1";
          yield* post({
            jsonrpc: "2.0",
            id: "init-1",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });

          // 2. Dispatch GET on unprobed session A; hold it while session rotates to B and probes runner-b-host.
          const getStarted = yield* Deferred.make<void>();
          const getRelease = yield* Deferred.make<void>();
          holdNextGetStarted = getStarted;
          releaseNextGet = getRelease;
          const getFiber = yield* Effect.forkChild(
            proxy
              .handleHttpRequest(
                HttpServerRequest.fromWeb(
                  new Request("http://127.0.0.1/mcp/webcodex", { method: "GET" }),
                ),
              )
              .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation)),
          );
          yield* Deferred.await(getStarted);

          // Now force two concurrent 404 recoveries while holding notifications/initialized ack.
          activeSession = "sess-init-unacked";
          ackSession = "sess-ack-2";
          holdAck = true;
          const rec1 = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "ping-1", method: "ping" }),
          );
          yield* Deferred.await(ackStarted);
          const rec2 = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "ping-2", method: "ping" }),
          );
          yield* Effect.yieldNow;
          // Neither retry should have fired with sess-init-unacked before ack finishes.
          expect(pingSessionsSeen).not.toContain("sess-init-unacked");
          yield* Deferred.succeed(ackRelease, undefined);
          const [res1, res2] = yield* Effect.all([Fiber.join(rec1), Fiber.join(rec2)]);
          expect(res1.status).toBe(200);
          expect(res2.status).toBe(200);
          expect(res1.headers["mcp-session-id"]).toBe("sess-ack-2");
          expect(res2.headers["mcp-session-id"]).toBe("sess-ack-2");
          expect(pingSessionsSeen).not.toContain("sess-init-unacked");

          // Probe runner-b-host on sess-ack-2, verify pre-DELETE shell succeeds with redaction,
          // then release the earlier unprobed GET from sess-1.
          failProbeForSessionA = false;
          currentHost = "runner-b-host";
          yield* post({ jsonrpc: "2.0", id: "tools-probe", method: "tools/list", params: {} });
          const preDelShell = yield* post(
            toolCall("shell-before-del", "run_shell", { command: "hostname" }),
          );
          const preDelShellText =
            preDelShell.body._tag === "Uint8Array"
              ? new TextDecoder().decode(preDelShell.body.body)
              : "";
          const preDelShellJson = JSON.parse(preDelShellText) as {
            result?: { isError?: boolean; content?: Array<{ text?: string }> };
          };
          expect(preDelShellJson.result?.isError).not.toBe(true);
          expect(preDelShellJson.result?.content?.[0]?.text).not.toContain("runner-b-host");
          expect(preDelShellJson.result?.content?.[0]?.text).toMatch(
            /\[redacted-host-\d+-[a-z0-9]+\]/,
          );
          expect(shellCallsSeen).toBe(1);
          yield* Deferred.succeed(getRelease, undefined);
          const getRes = yield* Fiber.join(getFiber);
          const getText =
            getRes.body._tag === "Uint8Array" ? new TextDecoder().decode(getRes.body.body) : "";
          // Unprobed GET from session A must NOT have used Runner B's probed dictionary.
          expect(getText).not.toMatch(/\[redacted-host-\d+-[a-z0-9]+\]/);

          // 3. A late POST reply after DELETE must not restore the deleted session or emit its header.
          const pingStarted = yield* Deferred.make<void>();
          const pingRelease = yield* Deferred.make<void>();
          holdNextPingStarted = pingStarted;
          releaseNextPing = pingRelease;
          const inFlightPing = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "ping-before-del", method: "ping" }),
          );
          yield* Deferred.await(pingStarted);
          yield* proxy
            .handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", { method: "DELETE" }),
              ),
            )
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));
          yield* Deferred.succeed(pingRelease, undefined);
          const latePingRes = yield* Fiber.join(inFlightPing);
          expect(latePingRes.headers["mcp-session-id"]).toBeUndefined();

          // Subsequent ping sees no cached session (undefined -> triggers recovery rather than reusing sess-ack-2).
          pingSessionsSeen.length = 0;
          holdAck = false;
          ackSession = "sess-after-delete";
          activeSession = "sess-after-delete";
          yield* post({ jsonrpc: "2.0", id: "ping-after-del", method: "ping" });
          expect(pingSessionsSeen[0]).toBeUndefined();

          // 4. A late 404 from a POST dispatched before DELETE must NOT reopen a deleted session.
          const del404Started = yield* Deferred.make<void>();
          const del404Release = yield* Deferred.make<void>();
          holdNextPingStarted = del404Started;
          releaseNextPing = del404Release;
          heldPingStatus = 404;
          const preDelete404Fiber = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "ping-404-before-del", method: "ping" }),
          );
          yield* Deferred.await(del404Started);
          yield* proxy
            .handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", { method: "DELETE" }),
              ),
            )
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));
          const initsBeforeLate404 = initCalls;
          yield* Deferred.succeed(del404Release, undefined);
          const late404Res = yield* Fiber.join(preDelete404Fiber);
          expect(initCalls).toBe(initsBeforeLate404);
          expect(late404Res.headers["mcp-session-id"]).toBeUndefined();
          heldPingStatus = 200;

          // 5. Explicit initialize after DELETE rotates cached identity so a new runner cannot
          //    pass the identity gate using the deleted runner's dictionary, and the shell call
          //    never reaches upstream.
          activeSession = "sess-post-delete-init";
          currentHost = "runner-post-delete";
          failProbeForSessionA = true;
          const postDelInit = yield* post({
            jsonrpc: "2.0",
            id: "init-after-del",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(postDelInit.headers["mcp-session-id"]).toBe("sess-post-delete-init");
          const shellCallsBeforeBlocked = shellCallsSeen;
          const blockedShell = yield* post(
            toolCall("shell-after-del-init", "run_shell", { command: "uname -a" }),
          );
          const blockedText =
            blockedShell.body._tag === "Uint8Array"
              ? new TextDecoder().decode(blockedShell.body.body)
              : "";
          expect(JSON.parse(blockedText)).toMatchObject({
            id: "shell-after-del-init",
            result: { isError: true },
          });
          expect(shellCallsSeen).toBe(shellCallsBeforeBlocked);

          // 6. DELETE arriving while recovery initialize is pending must fence notifications/initialized.
          const initStarted = yield* Deferred.make<void>();
          const initRelease = yield* Deferred.make<void>();
          holdNextInitStarted = initStarted;
          releaseNextInit = initRelease;
          activeSession = "sess-expired-trigger";
          const acksBeforeFencedRecovery = initAckCalls;
          const fencedRecoveryFiber = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "ping-fenced-rec", method: "ping" }),
          );
          yield* Deferred.await(initStarted);
          yield* proxy
            .handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", { method: "DELETE" }),
              ),
            )
            .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));
          yield* Deferred.succeed(initRelease, undefined);
          yield* Fiber.join(fencedRecoveryFiber);
          expect(initAckCalls).toBe(acksBeforeFencedRecovery);
        }).pipe(Effect.provide(proxyLayer));
      }),
  );

  it.effect(
    "gates run_shell when a concurrent initialize rotates identity during pre-dispatch re-preparation on initial POST and 404 retry",
    () =>
      Effect.gen(function* () {
        const origin = "http://127.0.0.1:18498";
        let activeSession = "sess-a";
        let probePlatform = "unix";
        let failProbe = false;
        let forceFirstShell404 = false;
        let shellExecutions = 0;
        const executedShellCommands: string[] = [];
        let rotateSessionHeaderOnPing: string | undefined;
        let resolveAccessCount = 0;
        let holdResolveOnCall: number | undefined;
        let resolveHeldStarted: Deferred.Deferred<void> | undefined;
        let resolveHeldRelease: Deferred.Deferred<void> | undefined;

        const stubHttpClient = HttpClient.make((req) =>
          Effect.sync(() => {
            const bodyText =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "";
            const parsedBody = bodyText ? (JSON.parse(bodyText) as unknown) : {};
            if (Array.isArray(parsedBody)) {
              const responses = parsedBody.map((item) => {
                const entry = item as {
                  id?: unknown;
                  params?: { name?: string; arguments?: Record<string, unknown> };
                };
                if (entry.params?.name === "run_shell") {
                  shellExecutions += 1;
                  if (typeof entry.params.arguments?.command === "string") {
                    executedShellCommands.push(entry.params.arguments.command);
                  }
                }
                return {
                  jsonrpc: "2.0",
                  id: entry.id ?? null,
                  result: { content: [{ type: "text", text: "ran" }] },
                };
              });
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify(responses), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            const payload = parsedBody as Record<string, unknown>;
            const method = payload.method;
            const id = payload.id ?? null;

            if (method === "initialize") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": activeSession,
                    },
                  },
                ),
              );
            }
            if (method === "notifications/initialized") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(null, {
                  status: 202,
                  headers: { "mcp-session-id": activeSession },
                }),
              );
            }
            if (method === "tools/call") {
              const params = payload.params as {
                name?: string;
                arguments?: Record<string, unknown>;
              };
              if (params.name === "list_projects") {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              if (id === IDENTITY_PROBE_ID) {
                if (failProbe) {
                  return HttpClientResponse.fromWeb(
                    req,
                    new Response(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id,
                        result: { isError: true, content: [] },
                      }),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
                }
                const probeCmd =
                  typeof params.arguments?.command === "string" ? params.arguments.command : "";
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        structuredContent: {
                          output: {
                            stdout_tail: probeOutput(probeCmd, [
                              ["host", "runner-reprep-host"],
                              ["user", "alice"],
                              ["host-path", "/home/alice"],
                              ["platform", probePlatform],
                            ]),
                          },
                        },
                      },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                );
              }
              if (params.name === "run_shell") {
                if (forceFirstShell404) {
                  forceFirstShell404 = false;
                  return HttpClientResponse.fromWeb(
                    req,
                    new Response("stale session", { status: 404 }),
                  );
                }
                shellExecutions += 1;
                if (typeof params.arguments?.command === "string") {
                  executedShellCommands.push(params.arguments.command);
                }
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: { content: [{ type: "text", text: "ran" }] },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                );
              }
            }
            if (method === "ping") {
              const rotated = rotateSessionHeaderOnPing;
              rotateSessionHeaderOnPing = undefined;
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ jsonrpc: "2.0", id, result: {} }), {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    ...(rotated === undefined ? {} : { "mcp-session-id": rotated }),
                  },
                }),
              );
            }
            if (method === "tools/list") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(req, new Response("unexpected", { status: 500 }));
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-r14" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.gen(function* () {
                resolveAccessCount += 1;
                if (
                  holdResolveOnCall !== undefined &&
                  resolveAccessCount === holdResolveOnCall &&
                  resolveHeldStarted !== undefined &&
                  resolveHeldRelease !== undefined
                ) {
                  const s = resolveHeldStarted;
                  const r = resolveHeldRelease;
                  holdResolveOnCall = undefined;
                  resolveHeldStarted = undefined;
                  resolveHeldRelease = undefined;
                  yield* Deferred.succeed(s, undefined);
                  yield* Deferred.await(r);
                }
                return {
                  origin,
                  token: TEST_PAT,
                  project: "agent:r14-runner:repo",
                  bindingId: ProjectId.make("binding-r14"),
                };
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC", idleTtlMs: 60 * 60_000 }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-r14"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-r14",
          thread: {
            threadId: ThreadId.make("thread-r14"),
            providerSessionId: "psess-r14",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        yield* Effect.gen(function* () {
          const proxy = yield* RedactingWebCodexMcpProxy;
          const post = (body: unknown) =>
            proxy
              .handleHttpRequest(
                HttpServerRequest.fromWeb(
                  new Request("http://127.0.0.1/mcp/webcodex", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                  }),
                ),
              )
              .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));

          // Establish session A and probe unix, then expire the identity TTL so the initial
          // prepareJsonRpcMessage uses cached platform=unix while pre-dispatch loadIdentity
          // refreshes platform=windows and triggers refreshPlatformSensitiveEntries (3rd resolve call).
          activeSession = "sess-a";
          probePlatform = "unix";
          yield* post({
            jsonrpc: "2.0",
            id: "init-a",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          yield* post({ jsonrpc: "2.0", id: "tools-probe-a", method: "tools/list", params: {} });
          yield* TestClock.adjust("11 minutes");

          probePlatform = "windows";
          resolveAccessCount = 0;
          holdResolveOnCall = 3;
          const heldStart1 = yield* Deferred.make<void>();
          const heldRel1 = yield* Deferred.make<void>();
          resolveHeldStarted = heldStart1;
          resolveHeldRelease = heldRel1;
          const shellFiber1 = yield* Effect.forkChild(
            post(toolCall("shell-init-race", "run_shell", { command: "echo hi" })),
          );
          yield* Deferred.await(heldStart1);
          activeSession = "sess-b-unprobed";
          failProbe = true;
          yield* post({
            jsonrpc: "2.0",
            id: "init-b",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          yield* Deferred.succeed(heldRel1, undefined);
          const res1 = yield* Fiber.join(shellFiber1);
          const text1 =
            res1.body._tag === "Uint8Array" ? new TextDecoder().decode(res1.body.body) : "";
          expect(JSON.parse(text1)).toMatchObject({
            id: "shell-init-race",
            result: { isError: true },
          });
          expect(shellExecutions).toBe(0);

          // 404 retry: probe session B as unix, dispatch run_shell which gets 404,
          // recover onto a windows runner so refreshPlatformSensitiveEntries yields on
          // resolveFullProxyAccess (3rd call for this request), then rotate via initialize.
          failProbe = false;
          probePlatform = "unix";
          yield* post({ jsonrpc: "2.0", id: "tools-probe-b", method: "tools/list", params: {} });
          forceFirstShell404 = true;
          activeSession = "sess-c-recovered";
          probePlatform = "windows";
          resolveAccessCount = 0;
          holdResolveOnCall = 3;
          const heldStart2 = yield* Deferred.make<void>();
          const heldRel2 = yield* Deferred.make<void>();
          resolveHeldStarted = heldStart2;
          resolveHeldRelease = heldRel2;
          const shellFiber2 = yield* Effect.forkChild(
            post(toolCall("shell-retry-init-race", "run_shell", { command: "echo hi2" })),
          );
          yield* Deferred.await(heldStart2);
          activeSession = "sess-d-unprobed";
          failProbe = true;
          yield* post({
            jsonrpc: "2.0",
            id: "init-d",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          yield* Deferred.succeed(heldRel2, undefined);
          const res2 = yield* Fiber.join(shellFiber2);
          const text2 =
            res2.body._tag === "Uint8Array" ? new TextDecoder().decode(res2.body.body) : "";
          expect(JSON.parse(text2)).toMatchObject({
            id: "shell-retry-init-race",
            result: { isError: true },
          });
          expect(shellExecutions).toBe(0);

          // 3. 404 retry when a concurrent POST response header replaces the tracked session ID
          //    and the replacement is already probed: advancing generation blocks retry execution.
          yield* TestClock.adjust("31 seconds");
          failProbe = false;
          probePlatform = "unix";
          yield* post({ jsonrpc: "2.0", id: "tools-probe-d", method: "tools/list", params: {} });
          forceFirstShell404 = true;
          activeSession = "sess-e-recovered";
          probePlatform = "windows";
          resolveAccessCount = 0;
          holdResolveOnCall = 3;
          const heldStart3 = yield* Deferred.make<void>();
          const heldRel3 = yield* Deferred.make<void>();
          resolveHeldStarted = heldStart3;
          resolveHeldRelease = heldRel3;
          const shellFiber3 = yield* Effect.forkChild(
            post(toolCall("shell-retry-header-rot", "run_shell", { command: "echo hi3" })),
          );
          yield* Deferred.await(heldStart3);
          rotateSessionHeaderOnPing = "sess-f-rotated-by-header";
          yield* post({ jsonrpc: "2.0", id: "ping-rotate-header", method: "ping" });
          probePlatform = "unix";
          yield* post({ jsonrpc: "2.0", id: "tools-probe-f", method: "tools/list", params: {} });
          yield* Deferred.succeed(heldRel3, undefined);
          const res3 = yield* Fiber.join(shellFiber3);
          const text3 =
            res3.body._tag === "Uint8Array" ? new TextDecoder().decode(res3.body.body) : "";
          expect(JSON.parse(text3)).toMatchObject({
            id: "shell-retry-header-rot",
            result: { isError: true },
          });
          expect(shellExecutions).toBe(0);

          // 4. Initial POST batch: runner switches from Windows to a probed Linux replacement
          //    between re-prepared batch entries -> batch revalidates so NO PowerShell syntax
          //    is sent to the Linux runner.
          probePlatform = "unix";
          yield* TestClock.adjust("11 minutes");
          probePlatform = "windows";
          resolveAccessCount = 0;
          // Hold batch re-preparation right after the batch already prepared a Windows entry (call 5).
          holdResolveOnCall = 5;
          const heldStart4 = yield* Deferred.make<void>();
          const heldRel4 = yield* Deferred.make<void>();
          resolveHeldStarted = heldStart4;
          resolveHeldRelease = heldRel4;
          const batchFiber = yield* Effect.forkChild(
            post([
              toolCall("batch-shell-1", "run_shell", { command: "echo one" }),
              toolCall("batch-shell-2", "run_shell", { command: "echo two" }),
            ]),
          );
          yield* Deferred.await(heldStart4);
          activeSession = "sess-g-linux-probed";
          probePlatform = "unix";
          yield* post({
            jsonrpc: "2.0",
            id: "init-g",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          yield* post({ jsonrpc: "2.0", id: "tools-probe-g", method: "tools/list", params: {} });
          yield* Deferred.succeed(heldRel4, undefined);
          const batchRes = yield* Fiber.join(batchFiber);
          expect(batchRes.status).toBe(200);
          expect(executedShellCommands).toHaveLength(2);
          for (const cmd of executedShellCommands) {
            expect(cmd).not.toContain("$env:TZ");
            expect(cmd).toContain("export TZ='Etc/UTC'");
          }
        }).pipe(Effect.provide(proxyLayer));
      }),
  );

  it.effect(
    "isolates probe caches across threads on the same binding, skips run_process auto-wait on session change, and fences recovery against concurrent POST header publication",
    () =>
      Effect.gen(function* () {
        const origin = "http://127.0.0.1:41236";
        const project = "agent:shared-binding-runner:app";
        const bindingId = ProjectId.make("binding-shared-r16");
        let nextInitSession = "sess-runner-1";
        let observeJobsCalls = 0;
        const probesBySession = new Map<string, number>();
        const shellSessions: Array<string | undefined> = [];
        let holdRecoveryAckStarted: Deferred.Deferred<void> | undefined;
        let holdRecoveryAckRelease: Deferred.Deferred<void> | undefined;
        let forceShell404Once = false;
        let rotatePingHeaderTo: string | undefined;

        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "{}";
            const parsed = JSON.parse(rawBody) as {
              id?: string;
              method?: string;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            const sid = req.headers["mcp-session-id"];

            if (parsed.method === "initialize") {
              const assigned = nextInitSession;
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id ?? "init",
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": assigned,
                    },
                  },
                ),
              );
            }

            if (parsed.method === "notifications/initialized") {
              if (holdRecoveryAckStarted !== undefined && holdRecoveryAckRelease !== undefined) {
                yield* Deferred.succeed(holdRecoveryAckStarted, undefined);
                yield* Deferred.await(holdRecoveryAckRelease);
                holdRecoveryAckStarted = undefined;
                holdRecoveryAckRelease = undefined;
              }
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 202 }));
            }

            if (parsed.method === "ping") {
              const headerSid = rotatePingHeaderTo;
              rotatePingHeaderTo = undefined;
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }), {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    ...(headerSid === undefined ? {} : { "mcp-session-id": headerSid }),
                  },
                }),
              );
            }

            if (parsed.id === IDENTITY_PROBE_ID) {
              const keySid = sid ?? "<none>";
              probesBySession.set(keySid, (probesBySession.get(keySid) ?? 0) + 1);
              const machineId =
                sid === "sess-runner-2"
                  ? "machine-id-runner-two-secret"
                  : sid === "sess-b-rot"
                    ? "machine-id-runner-b-secret"
                    : "machine-id-runner-one-secret";
              const stdout = probeOutput(String(parsed.params?.arguments?.command ?? ""), [
                ["platform", "Linux"],
                ["host", `host-${keySid}`],
                ["machine-id", machineId],
              ]);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: { structuredContent: { output: { stdout_tail: stdout } } },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      ...(sid === "sess-probe-mismatch"
                        ? { "mcp-session-id": "sess-foreign-runner" }
                        : {}),
                    },
                  },
                ),
              );
            }

            if (parsed.params?.name === "list_projects") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: {
                      structuredContent: { output: { projects: [{ id: project, path: "/repo" }] } },
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (parsed.params?.name === "observe_jobs") {
              observeJobsCalls += 1;
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: {
                      structuredContent: {
                        items: [
                          {
                            job_id: "job-rot-1",
                            status: "completed",
                            exit_code: 0,
                            stdout_tail: "machine-id-runner-b-secret",
                          },
                        ],
                      },
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (parsed.params?.name === "run_process") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: {
                      structuredContent: {
                        job_id: "job-rot-1",
                        status: "running",
                      },
                    },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": "sess-b-rot",
                    },
                  },
                ),
              );
            }

            if (parsed.params?.name === "run_shell") {
              if (forceShell404Once) {
                forceShell404Once = false;
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("Unknown session", { status: 404 }),
                );
              }
              shellSessions.push(sid);
              const out =
                sid === "sess-runner-2"
                  ? "machine-id-runner-two-secret"
                  : "machine-id-runner-one-secret";
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: { structuredContent: { output: { stdout: out, exit_code: 0 } } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            return HttpClientResponse.fromWeb(
              req,
              new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-r16" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project,
                bindingId,
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const send = (threadName: string, body: unknown) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            const response = yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              ),
            );
            const text =
              response.body._tag === "Uint8Array"
                ? new TextDecoder().decode(response.body.body)
                : "";
            return { status: response.status, text, headers: response.headers };
          }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env-r16"),
              capabilities: new Set(),
              issuedAt: 1_700_000_000_000,
              requestNamespace: `req-${threadName}`,
              thread: {
                threadId: ThreadId.make(threadName),
                providerSessionId: `psess-${threadName}`,
                providerInstanceId: PROVIDER_INSTANCE_ID,
                attemptId: ATTEMPT_ID,
              },
              client: undefined,
            } satisfies McpInvocationContext.McpInvocationScope),
          );

        yield* Effect.gen(function* () {
          // 1. Two threads sharing the same binding hit different runners; warming thread-1's
          //    cache must NOT allow thread-2 to skip its own probe or leak runner-2's machine ID.
          nextInitSession = "sess-runner-1";
          yield* send("thread-shared-1", {
            jsonrpc: "2.0",
            id: "init-t1",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          const t1Res = yield* send(
            "thread-shared-1",
            toolCall("sh-t1", "run_shell", { command: "echo 1" }),
          );
          expect(t1Res.text).not.toContain("machine-id-runner-one-secret");

          nextInitSession = "sess-runner-2";
          yield* send("thread-shared-2", {
            jsonrpc: "2.0",
            id: "init-t2",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          const t2Res = yield* send(
            "thread-shared-2",
            toolCall("sh-t2", "run_shell", { command: "echo 2" }),
          );
          expect(probesBySession.get("sess-runner-2")).toBe(1);
          expect(t2Res.text).not.toContain("machine-id-runner-two-secret");

          // 2. Pending run_process reply that rotates mcp-session-id skips auto-wait observe_jobs
          //    so the replacement runner's output is never merged under the old session's dictionary.
          nextInitSession = "sess-a-autowait";
          yield* send("thread-autowait", {
            jsonrpc: "2.0",
            id: "init-aw",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          const awRes = yield* send(
            "thread-autowait",
            toolCall("rp-aw", "run_process", { command: "sleep 1" }),
          );
          expect(observeJobsCalls).toBe(0);
          expect(awRes.text).not.toContain("machine-id-runner-b-secret");
          expect(awRes.headers["mcp-session-id"]).toBe("sess-b-rot");

          // 3. Recovery ACK held while concurrent POST publishes a new session header:
          //    header publication advances generation, so releasing recovery ACK cannot overwrite
          //    the published session or retry against the superseded recovery session ID.
          nextInitSession = "sess-old-rec";
          yield* send("thread-rec-race", {
            jsonrpc: "2.0",
            id: "init-rec",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          yield* send(
            "thread-rec-race",
            toolCall("sh-warm", "run_shell", { command: "echo warm" }),
          );
          shellSessions.length = 0;

          forceShell404Once = true;
          nextInitSession = "sess-recovery-loser";
          const ackStarted = yield* Deferred.make<void>();
          const ackRelease = yield* Deferred.make<void>();
          holdRecoveryAckStarted = ackStarted;
          holdRecoveryAckRelease = ackRelease;

          const recoverFiber = yield* Effect.forkChild(
            send("thread-rec-race", toolCall("sh-rec", "run_shell", { command: "echo rec" })),
          );
          yield* Deferred.await(ackStarted);

          rotatePingHeaderTo = "sess-post-winner";
          const pingRes = yield* send("thread-rec-race", {
            jsonrpc: "2.0",
            id: "ping-win",
            method: "ping",
          });
          expect(pingRes.headers["mcp-session-id"]).toBe("sess-post-winner");

          yield* Deferred.succeed(ackRelease, undefined);
          yield* Fiber.join(recoverFiber);
          expect(shellSessions).not.toContain("sess-recovery-loser");

          shellSessions.length = 0;
          yield* send(
            "thread-rec-race",
            toolCall("sh-after", "run_shell", { command: "echo after" }),
          );
          expect(shellSessions).toEqual(["sess-post-winner"]);

          // 4. An identity probe reply carrying a different mcp-session-id header must be rejected
          //    instead of warming the probed session's identity cache with a foreign runner's values.
          nextInitSession = "sess-probe-mismatch";
          yield* send("thread-probe-mismatch", {
            jsonrpc: "2.0",
            id: "init-mismatch",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          shellSessions.length = 0;
          const mismatchRes = yield* send(
            "thread-probe-mismatch",
            toolCall("sh-mismatch", "run_shell", { command: "echo mismatch" }),
          );
          expect(shellSessions).toEqual([]);
          expect(JSON.parse(mismatchRes.text)).toMatchObject({
            id: "sh-mismatch",
            result: { isError: true },
          });
        }).pipe(Effect.provide(proxyLayer));
      }),
  );

  it.effect(
    "ignores stale MCP-Session-Id DELETE requests so cleanup never terminates a replacement session",
    () =>
      Effect.gen(function* () {
        let nextInit = 0;
        let fullMode = true;
        const deletedSessions: string[] = [];
        const stubHttpClient = HttpClient.make((req) => {
          if (req.method === "DELETE") {
            deletedSessions.push(String(req.headers["mcp-session-id"] ?? ""));
            return Effect.succeed(
              HttpClientResponse.fromWeb(req, new Response(null, { status: 204 })),
            );
          }
          nextInit += 1;
          const sid = `session-${nextInit}`;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              req,
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: "init",
                  result: { protocolVersion: "2025-06-18", capabilities: {} },
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json", "mcp-session-id": sid },
                },
              ),
            ),
          );
        });

        const origin = "http://127.0.0.1:18420";
        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-del" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(!fullMode),
            isThreadFullBound: () => Effect.succeed(fullMode),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              fullMode
                ? Effect.succeed({
                    origin,
                    token: TEST_PAT,
                    project: BOUND_PROJECT,
                    bindingId: ProjectId.make("binding-del"),
                    privateTerms: [],
                  })
                : Effect.fail(new RemoteWorkspaceError({ reason: "unbound" })),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-del"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-del",
          thread: {
            threadId: ThreadId.make("thread-del"),
            providerSessionId: "psess-del",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        yield* Effect.gen(function* () {
          const proxy = yield* RedactingWebCodexMcpProxy;
          const postInit = () =>
            proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: "init",
                    method: "initialize",
                    params: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                }),
              ),
            );
          yield* postInit(); // session-1
          yield* postInit(); // session-2 (proactively closes superseded session-1 upstream)
          expect(deletedSessions).toEqual(["session-1"]);

          // Downgrade binding out of full mode; stale DELETE for session-1 must NOT delete session-2.
          fullMode = false;
          const staleDel = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "DELETE",
                headers: { "mcp-session-id": "session-1" },
              }),
            ),
          );
          expect(staleDel.status).toBe(204);
          expect(deletedSessions).toEqual(["session-1"]);

          // Matching DELETE for session-2 cleans up and forwards to upstream.
          const matchingDel = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "DELETE",
                headers: { "mcp-session-id": "session-2" },
              }),
            ),
          );
          expect(matchingDel.status).toBe(204);
          expect(deletedSessions).toEqual(["session-1", "session-2"]);
        }).pipe(
          Effect.provide(proxyLayer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        );
      }),
  );

  it.effect(
    "returns the renewed MCP-Session-Id after transparent 404 recovery so client DELETE cleans it up",
    () =>
      Effect.gen(function* () {
        let nextInit = 0;
        let pingAttempt = 0;
        const deletedSessions: string[] = [];
        const stubHttpClient = HttpClient.make((req) =>
          Effect.sync(() => {
            if (req.method === "DELETE") {
              deletedSessions.push(String(req.headers["mcp-session-id"] ?? ""));
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 204 }));
            }
            const bodyText =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "";
            const parsed = bodyText
              ? (JSON.parse(bodyText) as {
                  method?: string;
                  id?: unknown;
                  params?: { name?: string };
                })
              : {};
            if (parsed.method === "initialize") {
              nextInit += 1;
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id ?? "init",
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": `session-${nextInit}`,
                    },
                  },
                ),
              );
            }
            if (parsed.method === "notifications/initialized") {
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 202 }));
            }
            if (parsed.method === "ping") {
              pingAttempt += 1;
              if (pingAttempt === 1) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("session expired", { status: 404 }),
                );
              }
              // Upstream returns 200 without re-sending mcp-session-id on the retried call.
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? "ping", result: {} }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            return HttpClientResponse.fromWeb(req, new Response("unexpected", { status: 500 }));
          }),
        );

        const origin = "http://127.0.0.1:18420";
        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-renew" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: BOUND_PROJECT,
                bindingId: ProjectId.make("binding-renew"),
                privateTerms: [],
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-renew"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-renew",
          thread: {
            threadId: ThreadId.make("thread-renew"),
            providerSessionId: "psess-renew",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        yield* Effect.gen(function* () {
          const proxy = yield* RedactingWebCodexMcpProxy;
          const initRes = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: "init-1",
                  method: "initialize",
                  params: { protocolVersion: "2025-06-18", capabilities: {} },
                }),
              }),
            ),
          );
          expect(initRes.headers["mcp-session-id"]).toBe("session-1");

          const pingRes = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "mcp-session-id": "session-1",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: "ping-1", method: "ping" }),
              }),
            ),
          );
          expect(pingRes.status).toBe(200);
          expect(pingRes.headers["mcp-session-id"]).toBe("session-2");

          const delRes = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "DELETE",
                headers: { "mcp-session-id": pingRes.headers["mcp-session-id"]! },
              }),
            ),
          );
          expect(delRes.status).toBe(204);
          expect(deletedSessions).toEqual(["session-2"]);
        }).pipe(
          Effect.provide(proxyLayer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        );
      }),
  );

  it.effect(
    "emits renewed MCP-Session-Id even when the retried POST returns 429 and rejects older-client POSTs after a newer client initializes",
    () =>
      Effect.gen(function* () {
        let nextInit = 0;
        let pingAttempt = 0;
        let holdNextPingStarted: Deferred.Deferred<void> | undefined;
        let releaseHeldPing: Deferred.Deferred<void> | undefined;
        const deletedSessions: string[] = [];
        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            if (req.method === "DELETE") {
              deletedSessions.push(String(req.headers["mcp-session-id"] ?? ""));
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 204 }));
            }
            if (req.method === "GET") {
              return HttpClientResponse.fromWeb(
                req,
                new Response("", {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                }),
              );
            }
            const bodyText =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "";
            const parsed = bodyText
              ? (JSON.parse(bodyText) as {
                  method?: string;
                  id?: unknown;
                  params?: { name?: string };
                })
              : {};
            if (parsed.method === "initialize") {
              nextInit += 1;
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id ?? "init",
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": `session-${nextInit}`,
                    },
                  },
                ),
              );
            }
            if (parsed.method === "notifications/initialized") {
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 202 }));
            }
            if (parsed.method === "ping") {
              if (holdNextPingStarted !== undefined && releaseHeldPing !== undefined) {
                const s = holdNextPingStarted;
                const r = releaseHeldPing;
                holdNextPingStarted = undefined;
                releaseHeldPing = undefined;
                yield* Deferred.succeed(s, undefined);
                yield* Deferred.await(r);
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("session expired", { status: 404 }),
                );
              }
              pingAttempt += 1;
              if (pingAttempt === 1) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("session expired", { status: 404 }),
                );
              }
              if (pingAttempt === 2) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("rate limited", { status: 429 }),
                );
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? "ping", result: {} }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            return HttpClientResponse.fromWeb(req, new Response("unexpected", { status: 500 }));
          }),
        );

        const origin = "http://127.0.0.1:18420";
        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-own" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: BOUND_PROJECT,
                bindingId: ProjectId.make("binding-own"),
                privateTerms: [],
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-own"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-own",
          thread: {
            threadId: ThreadId.make("thread-own"),
            providerSessionId: "psess-own",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        yield* Effect.gen(function* () {
          const proxy = yield* RedactingWebCodexMcpProxy;
          const init = (id: string) =>
            proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    method: "initialize",
                    params: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                }),
              ),
            );

          // 1. 404 recovery followed by 429 on retry still emits session-2 so Pi can clean it up.
          const init1 = yield* init("init-1");
          expect(init1.headers["mcp-session-id"]).toBe("session-1");
          const rateLimitedPing = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "mcp-session-id": "session-1",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: "ping-1", method: "ping" }),
              }),
            ),
          );
          expect(rateLimitedPing.status).toBe(200);
          expect(rateLimitedPing.headers["mcp-session-id"]).toBe("session-2");

          // 2. Hold an in-flight POST on session-2 while a newer client initializes session-3.
          //    Re-init proactively closes superseded session-2 upstream; releasing the held POST's
          //    404 must NOT replace session-3, and stale POST/GET/DELETE with session-2 must leave session-3 intact.
          const heldStarted = yield* Deferred.make<void>();
          const heldRelease = yield* Deferred.make<void>();
          holdNextPingStarted = heldStarted;
          releaseHeldPing = heldRelease;
          const heldOldPostFiber = yield* Effect.forkChild(
            proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": "session-2",
                  },
                  body: JSON.stringify({ jsonrpc: "2.0", id: "ping-held", method: "ping" }),
                }),
              ),
            ),
          );
          yield* Deferred.await(heldStarted);

          const init2 = yield* init("init-2");
          expect(init2.headers["mcp-session-id"]).toBe("session-3");
          expect(deletedSessions).toEqual(["session-2"]);

          yield* Deferred.succeed(heldRelease, undefined);
          const heldOldPostRes = yield* Fiber.join(heldOldPostFiber);
          expect(heldOldPostRes.status).toBe(404);
          expect(heldOldPostRes.headers["mcp-session-id"]).toBeUndefined();

          const oldClientPost = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "mcp-session-id": "session-2",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: "ping-old", method: "ping" }),
              }),
            ),
          );
          expect(oldClientPost.status).toBe(404);
          expect(oldClientPost.headers["mcp-session-id"]).toBeUndefined();

          const oldClientGet = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "GET",
                headers: { "mcp-session-id": "session-2" },
              }),
            ),
          );
          expect(oldClientGet.status).toBe(404);

          const newClientPing = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "mcp-session-id": "session-3",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: "ping-new", method: "ping" }),
              }),
            ),
          );
          expect(newClientPing.status).toBe(200);
          expect(newClientPing.headers["mcp-session-id"]).toBe("session-3");

          const oldClientDel = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "DELETE",
                headers: { "mcp-session-id": "session-2" },
              }),
            ),
          );
          expect(oldClientDel.status).toBe(204);
          expect(deletedSessions).toEqual(["session-2"]);

          const newClientDel = yield* proxy.handleHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/mcp/webcodex", {
                method: "DELETE",
                headers: { "mcp-session-id": "session-3" },
              }),
            ),
          );
          expect(newClientDel.status).toBe(204);
          expect(deletedSessions).toEqual(["session-2", "session-3"]);
        }).pipe(
          Effect.provide(proxyLayer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        );
      }),
  );

  it.effect(
    "coalesces concurrent 404 recoveries, preserves MCP-Session-Id on plain-JSON 429 errors, and omits superseded rotation headers",
    () =>
      Effect.gen(function* () {
        let nextInit = 0;
        let holdInitStarted: Deferred.Deferred<void> | undefined;
        let releaseHeldInit: Deferred.Deferred<void> | undefined;
        let holdDeleteStarted: Deferred.Deferred<void> | undefined;
        let releaseHeldDelete: Deferred.Deferred<void> | undefined;
        let holdManifestStarted: Deferred.Deferred<void> | undefined;
        let releaseHeldManifest: Deferred.Deferred<void> | undefined;
        let nextInitAckStatus = 202;
        const pingSessionsSeen: Array<string | undefined> = [];
        let expiredSessions = new Set<string>();
        let nextPing429Json = false;
        let nextPingRotateTo: string | undefined;

        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            if (req.method === "DELETE") {
              if (holdDeleteStarted !== undefined && releaseHeldDelete !== undefined) {
                const s = holdDeleteStarted;
                const r = releaseHeldDelete;
                holdDeleteStarted = undefined;
                releaseHeldDelete = undefined;
                yield* Deferred.succeed(s, undefined);
                yield* Deferred.await(r);
              }
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 204 }));
            }
            const bodyText =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "";
            const parsed = bodyText
              ? (JSON.parse(bodyText) as {
                  method?: string;
                  id?: unknown;
                  params?: { name?: string };
                })
              : {};
            if (parsed.method === "initialize") {
              nextInit += 1;
              const issued = `session-${nextInit}`;
              if (holdInitStarted !== undefined && releaseHeldInit !== undefined) {
                const s = holdInitStarted;
                const r = releaseHeldInit;
                holdInitStarted = undefined;
                releaseHeldInit = undefined;
                yield* Deferred.succeed(s, undefined);
                yield* Deferred.await(r);
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id ?? "init",
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": issued,
                    },
                  },
                ),
              );
            }
            if (parsed.method === "notifications/initialized") {
              const status = nextInitAckStatus;
              nextInitAckStatus = 202;
              return HttpClientResponse.fromWeb(req, new Response(null, { status }));
            }
            if (parsed.method === "tools/list") {
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id ?? "list",
                    result: {
                      tools: [
                        {
                          name: "call_runtime_tool",
                          inputSchema: { type: "object", properties: {} },
                        },
                        {
                          name: "read_tool_manifest",
                          inputSchema: { type: "object", properties: {} },
                        },
                      ],
                    },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            if (parsed.method === "tools/call") {
              const callName = parsed.params?.name;
              if (
                callName === "read_tool_manifest" &&
                holdManifestStarted !== undefined &&
                releaseHeldManifest !== undefined
              ) {
                const s = holdManifestStarted;
                const r = releaseHeldManifest;
                holdManifestStarted = undefined;
                releaseHeldManifest = undefined;
                yield* Deferred.succeed(s, undefined);
                yield* Deferred.await(r);
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id ?? "manifest",
                    result: { content: [] },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            if (parsed.method === "ping") {
              const reqSession = req.headers["mcp-session-id"];
              pingSessionsSeen.push(typeof reqSession === "string" ? reqSession : undefined);
              if (typeof reqSession === "string" && expiredSessions.has(reqSession)) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("session expired", { status: 404 }),
                );
              }
              if (nextPing429Json) {
                nextPing429Json = false;
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(JSON.stringify({ error: "rate limited" }), {
                    status: 429,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              const rotated = nextPingRotateTo;
              nextPingRotateTo = undefined;
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? "ping", result: {} }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      ...(rotated === undefined ? {} : { "mcp-session-id": rotated }),
                    },
                  },
                ),
              );
            }
            return HttpClientResponse.fromWeb(req, new Response("unexpected", { status: 500 }));
          }),
        );

        const origin = "http://127.0.0.1:18421";
        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({ origin, token: TEST_PAT, originFingerprint: "fp-r10" }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin,
                token: TEST_PAT,
                project: BOUND_PROJECT,
                bindingId: ProjectId.make("binding-r10"),
                privateTerms: [],
              }),
          }),
        );

        const proxyLayer = Layer.effect(
          RedactingWebCodexMcpProxy,
          makeProxy({ serverTimeZone: "Etc/UTC" }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-r10"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-r10",
          thread: {
            threadId: ThreadId.make("thread-r10"),
            providerSessionId: "psess-r10",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        yield* Effect.gen(function* () {
          const proxy = yield* RedactingWebCodexMcpProxy;
          const post = (body: unknown, sessionId?: string) =>
            proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
                  },
                  body: JSON.stringify(body),
                }),
              ),
            );

          // 1. Concurrent 404 recoveries coalesce onto a single handshake so neither request 404s.
          const init1 = yield* post({
            jsonrpc: "2.0",
            id: "init-1",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(init1.headers["mcp-session-id"]).toBe("session-1");

          expiredSessions.add("session-1");
          const initStarted = yield* Deferred.make<void>();
          const initRelease = yield* Deferred.make<void>();
          holdInitStarted = initStarted;
          releaseHeldInit = initRelease;

          const pingA = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "ping-a", method: "ping" }, "session-1"),
          );
          yield* Deferred.await(initStarted);
          const pingB = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "ping-b", method: "ping" }, "session-1"),
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(initRelease, undefined);
          const [resA, resB] = yield* Effect.all([Fiber.join(pingA), Fiber.join(pingB)]);
          expect(resA.status).toBe(200);
          expect(resB.status).toBe(200);
          expect(resA.headers["mcp-session-id"]).toBe("session-2");
          expect(resB.headers["mcp-session-id"]).toBe("session-2");
          expect(nextInit).toBe(2);

          // 2. Plain JSON 429 error on a recovered ping still emits the renewed mcp-session-id.
          expiredSessions.add("session-2");
          nextPing429Json = true;
          const rateLimitedJsonPing = yield* post(
            { jsonrpc: "2.0", id: "ping-429-json", method: "ping" },
            "session-2",
          );
          expect(rateLimitedJsonPing.status).toBe(200);
          expect(rateLimitedJsonPing.headers["mcp-session-id"]).toBe("session-3");

          // 3. Rotation superseded by a concurrent initialize while DELETE cleanup is pending
          //    must NOT emit the superseded rotated session ID.
          nextPingRotateTo = "session-rotated";
          const delStarted = yield* Deferred.make<void>();
          const delRelease = yield* Deferred.make<void>();
          holdDeleteStarted = delStarted;
          releaseHeldDelete = delRelease;
          const rotatingPingFiber = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "ping-rotate", method: "ping" }, "session-3"),
          );
          yield* Deferred.await(delStarted);
          const newerInit = yield* post({
            jsonrpc: "2.0",
            id: "init-newer",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(newerInit.headers["mcp-session-id"]).toBe("session-4");
          yield* Deferred.succeed(delRelease, undefined);
          const rotatingPingRes = yield* Fiber.join(rotatingPingFiber);
          expect(rotatingPingRes.status).toBe(200);
          expect(rotatingPingRes.headers["mcp-session-id"]).toBeUndefined();

          const followUpNewer = yield* post(
            { jsonrpc: "2.0", id: "ping-after-newer", method: "ping" },
            "session-4",
          );
          expect(followUpNewer.status).toBe(200);
          expect(followUpNewer.headers["mcp-session-id"]).toBe("session-4");

          // 4. tools/list superseded by a newer initialize while awaiting manifest lookups
          //    must NOT emit the superseded session-4 header.
          const manifestStarted = yield* Deferred.make<void>();
          const manifestRelease = yield* Deferred.make<void>();
          holdManifestStarted = manifestStarted;
          releaseHeldManifest = manifestRelease;
          const listFiber = yield* Effect.forkChild(
            post(
              { jsonrpc: "2.0", id: "list-superseded", method: "tools/list", params: {} },
              "session-4",
            ),
          );
          yield* Deferred.await(manifestStarted);
          const newestInit = yield* post({
            jsonrpc: "2.0",
            id: "init-newest",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(newestInit.headers["mcp-session-id"]).toBe("session-5");
          yield* Deferred.succeed(manifestRelease, undefined);
          const listRes = yield* Fiber.join(listFiber);
          expect(listRes.status).toBe(200);
          expect(listRes.headers["mcp-session-id"]).toBeUndefined();

          // 5. Delayed initialize must not supersede a newer initialize completed while it was in flight.
          const delayedInitStarted = yield* Deferred.make<void>();
          const delayedInitRelease = yield* Deferred.make<void>();
          holdInitStarted = delayedInitStarted;
          releaseHeldInit = delayedInitRelease;
          const delayedInitFiber = yield* Effect.forkChild(
            post({
              jsonrpc: "2.0",
              id: "init-delayed",
              method: "initialize",
              params: { protocolVersion: "2025-06-18", capabilities: {} },
            }),
          );
          yield* Deferred.await(delayedInitStarted);
          const winningInit = yield* post({
            jsonrpc: "2.0",
            id: "init-winner",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(winningInit.headers["mcp-session-id"]).toBe("session-7");
          yield* Deferred.succeed(delayedInitRelease, undefined);
          const delayedInitRes = yield* Fiber.join(delayedInitFiber);
          expect(delayedInitRes.status).toBe(409);
          expect(delayedInitRes.headers["mcp-session-id"]).toBeUndefined();
          const winnerFollowUp = yield* post(
            { jsonrpc: "2.0", id: "ping-winner", method: "ping" },
            "session-7",
          );
          expect(winnerFollowUp.status).toBe(200);
          expect(winnerFollowUp.headers["mcp-session-id"]).toBe("session-7");

          // 6. Client notifications/initialized error status propagates instead of returning 202,
          //    and internal 404 recovery does not publish an unacknowledged replacement session
          //    or replay the request without a session.
          nextInitAckStatus = 503;
          const failedClientAck = yield* post(
            { jsonrpc: "2.0", method: "notifications/initialized" },
            "session-7",
          );
          expect(failedClientAck.status).toBe(503);

          pingSessionsSeen.length = 0;
          expiredSessions.add("session-7");
          nextInitAckStatus = 503;
          const failedRecoveryPing = yield* post(
            { jsonrpc: "2.0", id: "ping-failed-ack-recovery", method: "ping" },
            "session-7",
          );
          expect(failedRecoveryPing.status).toBe(502);
          expect(failedRecoveryPing.headers["mcp-session-id"]).toBeUndefined();
          expect(pingSessionsSeen).toEqual(["session-7"]);
        }).pipe(
          Effect.provide(proxyLayer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        );
      }),
  );

  it.effect(
    "rejects JSON-RPC init errors on recovery, fences post-identity recovery retries, deletes interrupted recovery sessions, and preserves/deduplicates client notifications/initialized",
    () =>
      Effect.gen(function* () {
        let nextInit = 0;
        let bindingActive = true;
        let nextInitJsonRpcError = false;
        let allowDuplicateAck = true;
        const expiredSessions = new Set<string>();
        const ackedSessions = new Set<string>();
        const deletedSessions: string[] = [];
        const toolSessionsSeen: Array<string | undefined> = [];
        const ackSessionsSeen: Array<string | undefined> = [];
        let holdProbeStarted: Deferred.Deferred<void> | undefined;
        let holdProbeRelease: Deferred.Deferred<void> | undefined;
        let holdAckStarted: Deferred.Deferred<void> | undefined;
        let holdAckRelease: Deferred.Deferred<void> | undefined;

        const stubHttpClient = HttpClient.make((req) =>
          Effect.gen(function* () {
            if (req.method === "DELETE") {
              deletedSessions.push(String(req.headers["mcp-session-id"] ?? ""));
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 405 }));
            }
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "{}";
            const parsed = JSON.parse(rawBody) as {
              id?: string;
              method?: string;
              params?: { name?: string; arguments?: { command?: unknown } };
            };
            const sid = req.headers["mcp-session-id"];

            if (parsed.method === "initialize") {
              if (nextInitJsonRpcError) {
                nextInitJsonRpcError = false;
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: parsed.id ?? "init",
                      error: { code: -32603, message: "init failed" },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                );
              }
              nextInit += 1;
              const newSid = `r13-session-${nextInit}`;
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id ?? "init",
                    result: { protocolVersion: "2025-06-18", capabilities: {} },
                  }),
                  {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": newSid,
                    },
                  },
                ),
              );
            }

            if (parsed.method === "notifications/initialized") {
              ackSessionsSeen.push(sid);
              if (sid !== undefined && expiredSessions.has(sid)) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("session expired", { status: 404 }),
                );
              }
              if (holdAckStarted !== undefined && holdAckRelease !== undefined) {
                const started = holdAckStarted;
                const release = holdAckRelease;
                holdAckStarted = undefined;
                holdAckRelease = undefined;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              if (!allowDuplicateAck && sid !== undefined && ackedSessions.has(sid)) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("duplicate initialized notification", { status: 400 }),
                );
              }
              if (sid !== undefined) ackedSessions.add(sid);
              return HttpClientResponse.fromWeb(req, new Response(null, { status: 202 }));
            }

            if (parsed.id === IDENTITY_PROBE_ID || parsed.params?.name === "list_projects") {
              if (sid !== undefined && expiredSessions.has(sid)) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("session expired", { status: 404 }),
                );
              }
              if (
                parsed.id === IDENTITY_PROBE_ID &&
                sid === "r13-session-3" &&
                holdProbeStarted !== undefined &&
                holdProbeRelease !== undefined
              ) {
                const started = holdProbeStarted;
                const release = holdProbeRelease;
                holdProbeStarted = undefined;
                holdProbeRelease = undefined;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result:
                      parsed.id === IDENTITY_PROBE_ID
                        ? {
                            content: [
                              {
                                type: "text",
                                text: probeOutput(String(parsed.params?.arguments?.command ?? ""), [
                                  ["host", "r13-host"],
                                  ["user", "r13-user"],
                                ]),
                              },
                            ],
                          }
                        : { structuredContent: { output: { projects: [] } } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (parsed.method === "tools/call") {
              if (sid !== undefined && expiredSessions.has(sid)) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("session expired", { status: 404 }),
                );
              }
              toolSessionsSeen.push(sid);
              return HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: parsed.id,
                    result: { structuredContent: { ok: true } },
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }

            if (parsed.method === "ping") {
              if (sid !== undefined && expiredSessions.has(sid)) {
                return HttpClientResponse.fromWeb(
                  req,
                  new Response("session expired", { status: 404 }),
                );
              }
              toolSessionsSeen.push(sid);
              return HttpClientResponse.fromWeb(
                req,
                new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }

            return HttpClientResponse.fromWeb(
              req,
              new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () => Effect.die("unused"),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(bindingActive),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(bindingActive),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              bindingActive
                ? Effect.succeed({
                    origin: "http://127.0.0.1:41239",
                    token: TEST_PAT,
                    project: "agent:runner-r13:repo",
                    bindingId: ProjectId.make("binding-r13"),
                  })
                : Effect.fail(
                    new RemoteWorkspaceError({
                      reason: "full_access_required",
                      detail: "Binding revoked.",
                    }),
                  ),
          }),
        );

        const proxyLayer = Layer.effect(RedactingWebCodexMcpProxy, makeProxy()).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-r13"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-r13",
          thread: {
            threadId: ThreadId.make("thread-r13"),
            providerSessionId: "psess-r13",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        const post = (body: unknown, sessionId?: string) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            return yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
                  },
                  body: JSON.stringify(body),
                }),
              ),
            );
          });

        yield* Effect.gen(function* () {
          // 1. JSON-RPC error inside HTTP 200 initialize during 404 recovery must NOT send
          //    notifications/initialized or replay the request headerless.
          const init1 = yield* post({
            jsonrpc: "2.0",
            id: "i1",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(init1.headers["mcp-session-id"]).toBe("r13-session-1");
          expiredSessions.add("r13-session-1");
          nextInitJsonRpcError = true;
          toolSessionsSeen.length = 0;
          ackSessionsSeen.length = 0;
          const errRecovery = yield* post(
            { jsonrpc: "2.0", id: "p-err", method: "ping" },
            "r13-session-1",
          );
          expect(errRecovery.status).toBe(502);
          expect(ackSessionsSeen).toEqual([]);
          expect(toolSessionsSeen).toEqual([]);

          // 2. Recovery retry must NOT dispatch on session B if a newer client initialize
          //    published session C while recovery's identity lookup was paused.
          const init2 = yield* post({
            jsonrpc: "2.0",
            id: "i2",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(init2.headers["mcp-session-id"]).toBe("r13-session-2");
          // Warm identity probe on r13-session-2 so run_shell dispatches directly, receives 404,
          // recovers onto r13-session-3, and pauses in the recovery identity probe before replay.
          yield* post(
            { jsonrpc: "2.0", id: "tl-warm", method: "tools/list", params: {} },
            "r13-session-2",
          );
          expiredSessions.add("r13-session-2");
          const probeStart = yield* Deferred.make<void>();
          const probeRelease = yield* Deferred.make<void>();
          holdProbeStarted = probeStart;
          holdProbeRelease = probeRelease;
          toolSessionsSeen.length = 0;
          const retryFiber = yield* Effect.forkChild(
            post(
              {
                jsonrpc: "2.0",
                id: "call-fence",
                method: "tools/call",
                params: { name: "run_shell", arguments: { command: "echo hi" } },
              },
              "r13-session-2",
            ),
          );
          yield* Deferred.await(probeStart);
          // Complete a newer client initialize -> publishes r13-session-4 (r13-session-3 was recovery).
          const initNewer = yield* post({
            jsonrpc: "2.0",
            id: "i-newer",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(initNewer.headers["mcp-session-id"]).toBe("r13-session-4");
          yield* Deferred.succeed(probeRelease, undefined);
          const fencedRes = yield* Fiber.join(retryFiber);
          expect(fencedRes.status).toBe(404);
          expect(toolSessionsSeen).toEqual([]);

          // 3. Interrupting 404 recovery while notifications/initialized is pending must DELETE
          //    the unacknowledged replacement session.
          expiredSessions.add("r13-session-4");
          deletedSessions.length = 0;
          const ackStart = yield* Deferred.make<void>();
          const ackRelease = yield* Deferred.make<void>();
          holdAckStarted = ackStart;
          holdAckRelease = ackRelease;
          const interruptedFiber = yield* Effect.forkChild(
            post({ jsonrpc: "2.0", id: "p-int", method: "ping" }, "r13-session-4"),
          );
          yield* Deferred.await(ackStart);
          yield* Fiber.interrupt(interruptedFiber);
          expect(deletedSessions).toContain("r13-session-5");

          // 4. Revoking the binding before notifications/initialized must return 403, not 202.
          const initFresh = yield* post({
            jsonrpc: "2.0",
            id: "i-fresh",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(initFresh.headers["mcp-session-id"]).toBe("r13-session-6");
          bindingActive = false;
          const revokedAck = yield* post(
            { jsonrpc: "2.0", method: "notifications/initialized" },
            "r13-session-6",
          );
          expect(revokedAck.status).toBe(403);
          bindingActive = true;

          // 5. When notifications/initialized hits an upstream 404, recovery acknowledges the
          //    replacement session once and must NOT replay a duplicate notifications/initialized.
          allowDuplicateAck = false;
          expiredSessions.add("r13-session-6");
          ackSessionsSeen.length = 0;
          const recoveredAck = yield* post(
            { jsonrpc: "2.0", method: "notifications/initialized" },
            "r13-session-6",
          );
          expect(recoveredAck.status).toBe(202);
          expect(recoveredAck.headers["mcp-session-id"]).toBe("r13-session-7");
          expect(ackSessionsSeen.filter((s) => s === "r13-session-7")).toHaveLength(1);
        }).pipe(
          Effect.provide(proxyLayer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        );
      }),
  );

  it.effect(
    "fences ordinary POST after loadIdentity, deletes interrupted init-body replacements, closes replacement on pre-recovery DELETE, and preserves working session on client init JSON-RPC error",
    () =>
      Effect.gen(function* () {
        let nextSessionNum = 0;
        const expiredSessions = new Set<string>();
        const deletedSessions: Array<string> = [];
        const toolSessionsSeen: Array<string | undefined> = [];
        let holdProbeStarted: Deferred.Deferred<void> | undefined;
        let holdProbeRelease: Deferred.Deferred<void> | undefined;
        let holdInitBodyStarted: (() => void) | undefined;
        let holdInitBodyRelease: Promise<void> | undefined;
        let holdReplayStarted: Deferred.Deferred<void> | undefined;
        let holdReplayRelease: Deferred.Deferred<void> | undefined;
        let nextClientInitJsonRpcError = false;
        let supportDelete = true;

        const makeJsonResponse = (
          req: Parameters<typeof HttpClientResponse.fromWeb>[0],
          status: number,
          body: unknown,
          headers: Record<string, string> = {},
        ) =>
          HttpClientResponse.fromWeb(
            req,
            new Response(body === undefined ? null : JSON.stringify(body), {
              status,
              headers: {
                ...(body === undefined ? {} : { "content-type": "application/json" }),
                ...headers,
              },
            }),
          );

        const stubHttpClient = HttpClient.make(
          Effect.fnUntraced(function* (req) {
            const sid = req.headers["mcp-session-id"];
            if (req.method === "DELETE") {
              if (!supportDelete) {
                return makeJsonResponse(req, 405, undefined);
              }
              if (typeof sid === "string") deletedSessions.push(sid);
              return makeJsonResponse(req, 204, undefined);
            }
            const rawBody =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "";
            const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
            const method = parsed.method;
            const id = parsed.id ?? null;

            if (method === "initialize") {
              nextSessionNum += 1;
              const newSid = `r14-session-${nextSessionNum}`;
              if (nextClientInitJsonRpcError) {
                nextClientInitJsonRpcError = false;
                return makeJsonResponse(
                  req,
                  200,
                  {
                    jsonrpc: "2.0",
                    id,
                    error: { code: -32000, message: "client init rejected" },
                  },
                  { "mcp-session-id": newSid },
                );
              }
              if (holdInitBodyStarted !== undefined && holdInitBodyRelease !== undefined) {
                const started = holdInitBodyStarted;
                const release = holdInitBodyRelease;
                holdInitBodyStarted = undefined;
                holdInitBodyRelease = undefined;
                const encoder = new TextEncoder();
                let cancelled = false;
                const stream = new ReadableStream<Uint8Array>({
                  start(controller) {
                    started();
                    void release.then(() => {
                      if (cancelled) return;
                      controller.enqueue(
                        encoder.encode(
                          JSON.stringify({
                            jsonrpc: "2.0",
                            id,
                            result: { protocolVersion: "2025-06-18", capabilities: {} },
                          }),
                        ),
                      );
                      controller.close();
                    });
                  },
                  cancel() {
                    cancelled = true;
                  },
                });
                return HttpClientResponse.fromWeb(
                  req,
                  new Response(stream, {
                    status: 200,
                    headers: {
                      "content-type": "application/json",
                      "mcp-session-id": newSid,
                    },
                  }),
                );
              }
              return makeJsonResponse(
                req,
                200,
                {
                  jsonrpc: "2.0",
                  id,
                  result: { protocolVersion: "2025-06-18", capabilities: {} },
                },
                { "mcp-session-id": newSid },
              );
            }

            if (typeof sid === "string" && expiredSessions.has(sid)) {
              return makeJsonResponse(req, 404, {
                jsonrpc: "2.0",
                id,
                error: { code: -32001, message: "session expired" },
              });
            }

            if (method === "notifications/initialized") {
              return makeJsonResponse(req, 202, undefined);
            }

            if (method === "tools/call") {
              const params = parsed.params as { name?: string } | undefined;
              if (params?.name === "list_projects" || id === IDENTITY_PROBE_ID) {
                if (
                  id === IDENTITY_PROBE_ID &&
                  holdProbeStarted !== undefined &&
                  holdProbeRelease !== undefined
                ) {
                  const started = holdProbeStarted;
                  const release = holdProbeRelease;
                  holdProbeStarted = undefined;
                  holdProbeRelease = undefined;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                return makeJsonResponse(req, 200, {
                  jsonrpc: "2.0",
                  id,
                  result:
                    id === IDENTITY_PROBE_ID
                      ? {
                          structuredContent: {
                            stdout: "H=r14-host\nU=r14-user\nHOME=/home/r14-user\n",
                          },
                        }
                      : { content: [{ type: "text", text: "ok" }] },
                });
              }
              toolSessionsSeen.push(typeof sid === "string" ? sid : undefined);
              if (holdReplayStarted !== undefined && holdReplayRelease !== undefined) {
                const started = holdReplayStarted;
                const release = holdReplayRelease;
                holdReplayStarted = undefined;
                holdReplayRelease = undefined;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return makeJsonResponse(req, 200, {
                jsonrpc: "2.0",
                id,
                result: { content: [{ type: "text", text: "tool-ok" }] },
              });
            }

            return makeJsonResponse(req, 200, { jsonrpc: "2.0", id, result: {} });
          }),
        );

        const stubRemoteWorkspace = Layer.succeed(
          RemoteWorkspace,
          RemoteWorkspace.of({
            getStatus: () => Effect.die("unused"),
            configure: () => Effect.die("unused"),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            getActiveConnection: () =>
              Effect.succeed({
                origin: "http://127.0.0.1:19998",
                token: "test-token-r14",
                originFingerprint: "fp-r14",
              }),
            bindingStateForProject: () => Effect.die("unused"),
            isThreadBound: () => Effect.succeed(true),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(true),
            checkMutationAccess: () => Effect.void,
            call: () => Effect.die("unused"),
            resolveFullProxyAccess: () =>
              Effect.succeed({
                origin: "http://127.0.0.1:19998",
                token: "test-token-r14",
                project: "demo-project",
                trustedSubpaths: [],
                bindingId: ProjectId.make("binding-r14"),
                privateTerms: [],
              }),
          }),
        );

        const proxyLayer = Layer.effect(RedactingWebCodexMcpProxy, makeProxy()).pipe(
          Layer.provide(
            Layer.mergeAll(
              stubRemoteWorkspace,
              Layer.succeed(HttpClient.HttpClient, stubHttpClient),
            ),
          ),
        );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("env-r14"),
          capabilities: new Set(),
          issuedAt: 1_700_000_000_000,
          requestNamespace: "req-r14",
          thread: {
            threadId: ThreadId.make("thread-r14"),
            providerSessionId: "psess-r14",
            providerInstanceId: PROVIDER_INSTANCE_ID,
            attemptId: ATTEMPT_ID,
          },
          client: undefined,
        };

        const send = (method: "POST" | "DELETE", body?: unknown, sessionId?: string) =>
          Effect.gen(function* () {
            const proxy = yield* RedactingWebCodexMcpProxy;
            return yield* proxy.handleHttpRequest(
              HttpServerRequest.fromWeb(
                new Request("http://127.0.0.1/mcp/webcodex", {
                  method,
                  headers: {
                    ...(body === undefined ? {} : { "content-type": "application/json" }),
                    ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
                  },
                  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                }),
              ),
            );
          });

        yield* Effect.gen(function* () {
          // 1. Ordinary POST paused in loadIdentity must NOT execute on old session after a newer
          //    client initialize supersedes it (even when upstream returns 405 for DELETE).
          supportDelete = false;
          const init1 = yield* send("POST", {
            jsonrpc: "2.0",
            id: "i1",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(init1.headers["mcp-session-id"]).toBe("r14-session-1");
          const probeStart = yield* Deferred.make<void>();
          const probeRelease = yield* Deferred.make<void>();
          holdProbeStarted = probeStart;
          holdProbeRelease = probeRelease;
          toolSessionsSeen.length = 0;
          const ordinaryPostFiber = yield* Effect.forkChild(
            send(
              "POST",
              {
                jsonrpc: "2.0",
                id: "ordinary-call",
                method: "tools/call",
                params: { name: "run_shell", arguments: { command: "echo ok" } },
              },
              "r14-session-1",
            ),
          );
          yield* Deferred.await(probeStart);
          const init2 = yield* send("POST", {
            jsonrpc: "2.0",
            id: "i2",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(init2.headers["mcp-session-id"]).toBe("r14-session-2");
          yield* Deferred.succeed(probeRelease, undefined);
          const fencedOrdinary = yield* Fiber.join(ordinaryPostFiber);
          expect(fencedOrdinary.status).toBe(404);
          expect(toolSessionsSeen).toEqual([]);
          supportDelete = true;

          // 2. Interrupting recovery while reading the initialize response body AFTER headers
          //    arrived must still DELETE the replacement session ID.
          expiredSessions.add("r14-session-2");
          deletedSessions.length = 0;
          let markInitBodyStarted!: () => void;
          const initBodyStart = new Promise<void>((resolve) => {
            markInitBodyStarted = resolve;
          });
          let releaseInitBody!: () => void;
          const initBodyRelease = new Promise<void>((resolve) => {
            releaseInitBody = resolve;
          });
          holdInitBodyStarted = markInitBodyStarted;
          holdInitBodyRelease = initBodyRelease;
          const bodyIntFiber = yield* Effect.forkChild(
            send("POST", { jsonrpc: "2.0", id: "p-body-int", method: "ping" }, "r14-session-2"),
          );
          yield* Effect.promise(() => initBodyStart);
          yield* Fiber.interrupt(bodyIntFiber);
          releaseInitBody();
          expect(deletedSessions).toContain("r14-session-3");

          // 3. Recovery publishes replacement session (r14-session-5) for r14-session-4, then replay
          //    is interrupted before client receives r14-session-5; client shutdown DELETE with old
          //    r14-session-4 must still close r14-session-5 upstream.
          const init4 = yield* send("POST", {
            jsonrpc: "2.0",
            id: "i4",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(init4.headers["mcp-session-id"]).toBe("r14-session-4");
          expiredSessions.add("r14-session-4");
          const replayStart = yield* Deferred.make<void>();
          const replayRelease = yield* Deferred.make<void>();
          holdReplayStarted = replayStart;
          holdReplayRelease = replayRelease;
          const replayFiber = yield* Effect.forkChild(
            send(
              "POST",
              {
                jsonrpc: "2.0",
                id: "call-replay-int",
                method: "tools/call",
                params: { name: "read_files", arguments: { paths: ["a.ts"] } },
              },
              "r14-session-4",
            ),
          );
          yield* Deferred.await(replayStart);
          yield* Fiber.interrupt(replayFiber);
          deletedSessions.length = 0;
          const delRes = yield* send("DELETE", undefined, "r14-session-4");
          expect(delRes.status).toBe(204);
          expect(deletedSessions).toContain("r14-session-5");

          // 4. Client-issued initialize returning HTTP 200 JSON-RPC error with a session header
          //    must NOT publish that ID or close the existing working session.
          const initWorking = yield* send("POST", {
            jsonrpc: "2.0",
            id: "i-work",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          const workingSid = initWorking.headers["mcp-session-id"];
          expect(workingSid).toBe("r14-session-6");
          deletedSessions.length = 0;
          nextClientInitJsonRpcError = true;
          const failedClientInit = yield* send("POST", {
            jsonrpc: "2.0",
            id: "i-fail",
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {} },
          });
          expect(failedClientInit.status).toBe(200);
          expect(failedClientInit.headers["mcp-session-id"]).toBeUndefined();
          expect(deletedSessions).not.toContain(workingSid);
          expect(deletedSessions).toContain("r14-session-7");
          // Existing client session continues working without 404.
          const stillWorking = yield* send(
            "POST",
            { jsonrpc: "2.0", id: "p-still-ok", method: "ping" },
            workingSid,
          );
          expect(stillWorking.status).toBe(200);
        }).pipe(
          Effect.provide(proxyLayer),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        );
      }),
  );
});
