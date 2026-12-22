// @effect-diagnostics nodeBuiltinImport:off -- These checks inspect repository sources and real symlinks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  CLIENT_GUARDED_RPC_SCOPES,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  WsRpcGroup,
  clientRpcRequiredScopes,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Tool } from "effect/ai";
import { expect, it } from "@effect/vitest";
import {
  callsIn,
  effectBoundaryViolations,
  featureSqlViolations,
  mcpWriteHandlers,
  mcpWriteHints,
} from "../../../../scripts/lib/architecture-source.ts";
import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import { MemoryToolkit } from "../mcp/toolkits/memory/tools.ts";
import { ProposalsToolkit } from "../mcp/toolkits/proposals/tools.ts";
import { assertIsolatedTestDbPath } from "../testUtils/assertIsolatedTestDbPath.ts";

const root = NodePath.resolve(import.meta.dirname, "../../../..");
const source = (path: string) => NodeFSP.readFile(NodePath.join(root, path), "utf8");
const productionFiles = async (directory: string) => {
  const entries = await NodeFSP.readdir(NodePath.join(root, directory), {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.[cm]?tsx?$/u.test(entry.name) &&
        !/\.(?:test|testkit|spec|d)\.[cm]?tsx?$/u.test(entry.name),
    )
    .map((entry) => NodePath.relative(root, NodePath.join(entry.parentPath, entry.name)));
};

const methods = new Map<string, string>([
  ...Object.entries(WS_METHODS).map(([key, value]) => [`WS_METHODS.${key}`, value] as const),
  ...Object.entries(ORCHESTRATION_V2_WS_METHODS).map(
    ([key, value]) => [`ORCHESTRATION_V2_WS_METHODS.${key}`, value] as const,
  ),
]);
const readCommands = new Set<string>([
  WS_METHODS.deviceDetail,
  WS_METHODS.workspaceLayoutCommands,
  WS_METHODS.issuesList,
  WS_METHODS.issuesComments,
  WS_METHODS.mcpAppsToolInfo,
  WS_METHODS.mcpAppsReadResource,
  WS_METHODS.pullRequestsThreadComments,
  WS_METHODS.pullRequestsDiffFileContents,
  WS_METHODS.pullRequestsInvalidate,
  WS_METHODS.reviewGetDiffFileContents,
  WS_METHODS.serverListAcpRegistrySessions,
  WS_METHODS.serverListAcpRegistryProviders,
  WS_METHODS.sourceControlAppAccess,
  WS_METHODS.sourceControlStarred,
  WS_METHODS.vcsListRefs,
  WS_METHODS.vcsRefreshBranch,
  WS_METHODS.vcsRefreshStatus,
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
]);
const payloadGuarded = new Map<string, string>([
  [WS_METHODS.deviceList, "Device inspection and installing a helper use different server scopes."],
  [
    WS_METHODS.deviceEasAccount,
    "A read probe can use a saved credential, while a named secret reference requires provider authority.",
  ],
  [
    WS_METHODS.serverUpdateSettings,
    "Settings writes derive their scopes from patch fields and provider-instance changes.",
  ],
  [
    WS_METHODS.secretsAnswerRequest,
    "Secret answers check the additional provider scope for stored-secret references.",
  ],
  [
    WS_METHODS.serverRetryResourceTelemetry,
    "Reissuing a telemetry request requires maintenance and diagnostics access.",
  ],
  [
    WS_METHODS.projectsMutate,
    "Project command checks inspect the command type and project administration fields.",
  ],
  [
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    "Orchestration authorization depends on the command discriminant.",
  ],
  [
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    "Launch checks thread access, memory admission and launch policy.",
  ],
]);
const reviewedCommands = new Map<string, string>([
  [
    WS_METHODS.serverUpdateServer,
    "The compatibility update runs before a regular environment session is available.",
  ],
  [
    WS_METHODS.assetsPersistChatAttachments,
    "Attachment bytes persist as part of the authorized orchestration send.",
  ],
]);
const rpcViolations = (
  commands: Iterable<string>,
  server: Readonly<Record<string, string>>,
  client: Readonly<Record<string, string>>,
) => {
  const violations: string[] = [];
  for (const method of WsRpcGroup.requests.keys()) {
    if (!Object.hasOwn(server, method)) violations.push(`${method}: missing server scope`);
  }
  for (const method of commands) {
    if (!WsRpcGroup.requests.has(method)) violations.push(`${method}: missing descriptor`);
    else if (readCommands.has(method) || payloadGuarded.has(method) || reviewedCommands.has(method))
      continue;
    else if (client[method] !== server[method])
      violations.push(`${method}: client and server scopes differ`);
  }
  return violations;
};

it("aligns RPC command declarations with server and client authorization", async () => {
  const ws = await source("apps/server/src/ws.ts");
  expect(callsIn(ws)).toContainEqual(expect.objectContaining({ callee: "WsRpcGroup.middleware" }));
  const directories = [
    "packages/client-runtime/src",
    "apps/web/src/state",
    "apps/mobile/src/features",
  ];
  const files = (await Promise.all(directories.map(productionFiles))).flat();
  const commands = new Set<string>();
  for (const path of files) {
    for (const call of callsIn(await source(path))) {
      const key =
        call.callee === "write"
          ? call.arguments[0]
          : call.callee === "createEnvironmentRpcCommand"
            ? call.tag
            : path.endsWith("/operations/commands.ts") &&
                (call.callee === "request" || call.callee === "requestInSession")
              ? call.arguments[call.callee === "request" ? 0 : 1]
              : undefined;
      if (key === undefined) continue;
      const method = methods.get(key);
      if (method !== undefined) commands.add(method);
    }
  }
  expect(commands.has(WS_METHODS.memorySave)).toBe(true);
  expect(rpcViolations(commands, RPC_REQUIRED_SCOPES, CLIENT_GUARDED_RPC_SCOPES)).toEqual([]);
  for (const method of [...payloadGuarded.keys(), ...reviewedCommands.keys(), ...readCommands]) {
    expect(commands.has(method), method).toBe(true);
  }
  const { [WS_METHODS.memorySave]: _save, ...withoutSave } = CLIENT_GUARDED_RPC_SCOPES;
  expect(rpcViolations([WS_METHODS.memorySave], RPC_REQUIRED_SCOPES, withoutSave)).toEqual([
    `${WS_METHODS.memorySave}: client and server scopes differ`,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.memorySave, {})).toContain(
    CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.memorySave],
  );
});

it("keeps feature persistence and Effect execution behind service boundaries", async () => {
  const server = "apps/server/src";
  const domain = (
    await Promise.all(
      ["memory", "proposals", "workflows"].map((area) => productionFiles(`${server}/${area}`)),
    )
  ).flat();
  const updates = (await productionFiles(`${server}/cloud`)).filter((file) =>
    /update/iu.test(NodePath.basename(file)),
  );
  for (const path of [...domain, ...updates]) {
    expect(effectBoundaryViolations(await source(path)), path).toEqual([]);
  }
  const handlers = (await productionFiles(`${server}/mcp/toolkits`)).filter((file) =>
    file.endsWith("/handlers.ts"),
  );
  for (const path of [`${server}/ws.ts`, `${server}/mcp/McpHttpServer.ts`, ...handlers]) {
    expect(featureSqlViolations(await source(path)), path).toEqual([]);
  }
  expect(
    effectBoundaryViolations(
      'import * as Runtime from "effect/ManagedRuntime"; Runtime.make(layer);',
    ),
  ).toEqual(["Runtime.make"]);
  expect(
    effectBoundaryViolations('import { runPromise as run } from "effect/Effect"; run(program);'),
  ).toEqual(["run"]);
  expect(
    featureSqlViolations("const result = yield* sql`SELECT * FROM optimization_proposals`;"),
  ).toEqual(["optimization_proposals"]);
  expect(featureSqlViolations("const result = yield* sql`SELECT * FROM workflow_waits`;")).toEqual([
    "workflow_waits",
  ]);
});

const toolPolicyViolations = (input: {
  readonly name: string;
  readonly writes: boolean;
  readonly readonlyHint: boolean;
  readonly alwaysLoad: boolean;
  readonly direct: boolean;
}) => [
  ...(input.writes && input.readonlyHint ? [`${input.name}: write advertised as read-only`] : []),
  ...(input.alwaysLoad || input.direct ? [`${input.name}: exposed before tool search`] : []),
];

it.effect(
  "keeps registered memory and proposal tools guarded and within the proxy schema budget",
  () =>
    Effect.gen(function* () {
      const transport = yield* Effect.promise(() => source("apps/server/src/mcp/McpHttpServer.ts"));
      const registrations = callsIn(transport).filter(
        ({ callee }) => callee === "toolkitRegistration",
      );
      const handlers = yield* Effect.promise(() => productionFiles("apps/server/src/mcp/toolkits"));
      const registeredHandlers = yield* Effect.promise(() =>
        Promise.all(
          handlers
            .filter((path) => path.endsWith("/handlers.ts"))
            .map(async (path) => callsIn(await source(path))),
        ),
      );
      const guarded = registeredHandlers.flatMap((calls) =>
        calls
          .filter(({ callee }) => callee === "McpToolAccess.toLayer")
          .map(({ arguments: [toolkit] }) => toolkit),
      );
      const unguarded = (calls: ReturnType<typeof callsIn>) =>
        calls
          .filter(
            ({ callee, arguments: [toolkit] }) =>
              callee === "toolkitRegistration" && !guarded.includes(toolkit),
          )
          .map(({ arguments: [toolkit] }) => toolkit);
      expect(unguarded(registrations)).toEqual([]);
      expect(registrations.map((call) => call.arguments[0])).toEqual(
        expect.arrayContaining(["MemoryToolkit", "ProposalsToolkit"]),
      );
      expect(
        unguarded(
          callsIn("toolkitRegistration(UncheckedToolkit, UncheckedToolkit.toLayer(handlers))"),
        ),
      ).toEqual(["UncheckedToolkit"]);
      const sources = yield* Effect.promise(() => Promise.all(handlers.map(source)));
      const readonly = new Set(sources.flatMap((file) => [...mcpWriteHints(file)]));
      const writes = new Set(sources.flatMap((file) => [...mcpWriteHandlers(file)]));
      const callerOutput = "submit_output";
      // A Plan-mode agent can return its own turn output without changing the workspace.
      expect([...writes].filter((name) => readonly.has(name))).toEqual([callerOutput]);
      expect(
        mcpWriteHandlers("const h = { probe: McpToolAccess.writes(handler) };").has("probe"),
      ).toBe(true);
      expect(
        mcpWriteHints('Tool.make("probe", options).annotate(Tool.Readonly, true)').has("probe"),
      ).toBe(true);
      const pool = { ...MemoryToolkit.tools, ...ProposalsToolkit.tools };
      const exposure = McpToolExposure.make(
        () => [],
        () => Effect.void,
      );

      for (const [name, tool] of Object.entries(pool)) {
        const meta = Context.getOrUndefined(tool.annotations, Tool.Meta);
        expect(
          toolPolicyViolations({
            name,
            writes: writes.has(name),
            readonlyHint: Context.get(tool.annotations, Tool.Readonly),
            alwaysLoad: meta?.["anthropic/alwaysLoad"] === true,
            direct:
              exposure.isListed("test", name) || exposure.isListed("test", name, "deferred-proxy"),
          }),
        ).toEqual([]);
      }
      expect(
        toolPolicyViolations({
          name: "memory_save",
          writes: true,
          readonlyHint: true,
          alwaysLoad: true,
          direct: true,
        }),
      ).toEqual([
        "memory_save: write advertised as read-only",
        "memory_save: exposed before tool search",
      ]);
      const oversized = "界".repeat(4_000);
      const proxy = McpToolExposure.make(
        () => [
          { name: "probe_small", description: "probe", inputSchema: { type: "string" } },
          { name: "probe_large", description: "probe", inputSchema: { description: oversized } },
        ],
        () => Effect.void,
      );
      const results = yield* proxy.search("test", "probe", { mode: "deferred-proxy" });
      expect(results).toEqual([
        { name: "probe_small", description: "probe", inputSchema: { type: "string" } },
        { name: "probe_large", description: "probe" },
      ]);
      const bytes = (tools: unknown) => Buffer.byteLength(JSON.stringify({ tools }));
      expect(bytes(results)).toBeLessThanOrEqual(8_000);
      expect(
        bytes([{ name: "probe_large", inputSchema: { description: oversized } }]),
      ).toBeGreaterThan(8_000);
    }),
);

it("accepts isolated SQLite fixtures and rejects aliases into live userdata", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-db-guard-"));
  try {
    const liveUserdata = NodePath.join(directory, ".t3", "userdata");
    const fixtureRoot = NodePath.join(directory, "fixture");
    const alias = NodePath.join(fixtureRoot, "alias");
    await NodeFSP.mkdir(liveUserdata, { recursive: true });
    await NodeFSP.mkdir(fixtureRoot);
    await NodeFSP.symlink(liveUserdata, alias, "dir");
    const dangling = NodePath.join(fixtureRoot, "dangling.sqlite");
    await NodeFSP.symlink(NodePath.join(liveUserdata, "statev2.sqlite"), dangling, "file");
    const options = { liveUserdata, fixtureRoot };
    await expect(assertIsolatedTestDbPath(":memory:", options)).resolves.toBeUndefined();
    await expect(
      assertIsolatedTestDbPath(NodePath.join(fixtureRoot, "statev2.sqlite"), options),
    ).resolves.toBeUndefined();
    await expect(
      assertIsolatedTestDbPath(NodePath.join(alias, "nested", "statev2.sqlite"), options),
    ).rejects.toThrow("inside live");
    await expect(assertIsolatedTestDbPath(liveUserdata, options)).rejects.toThrow("inside live");
    await expect(assertIsolatedTestDbPath(dangling, options)).rejects.toThrow("inside live");
    const liveDbFile = NodePath.join(liveUserdata, "statev2.sqlite");
    await NodeFSP.writeFile(liveDbFile, "");
    const hardLink = NodePath.join(fixtureRoot, "hardlink.sqlite");
    await NodeFSP.link(liveDbFile, hardLink);
    await expect(assertIsolatedTestDbPath(hardLink, options)).rejects.toThrow("inside live");
    await expect(
      assertIsolatedTestDbPath(`${alias}/../userdata/statev2.sqlite`, options),
    ).rejects.toThrow("normalized");

    // Default homeDir mode protects both ~/.zxcz/userdata and ~/.t3/userdata.
    const zxczUserdata = NodePath.join(directory, ".zxcz", "userdata");
    await NodeFSP.mkdir(zxczUserdata, { recursive: true });
    const zxczAlias = NodePath.join(fixtureRoot, "zxcz-alias");
    await NodeFSP.symlink(zxczUserdata, zxczAlias, "dir");
    await expect(
      assertIsolatedTestDbPath(NodePath.join(zxczAlias, "statev2.sqlite"), {
        homeDir: directory,
        fixtureRoot,
      }),
    ).rejects.toThrow("inside live");
    await expect(
      assertIsolatedTestDbPath(NodePath.join(alias, "statev2.sqlite"), {
        homeDir: directory,
        fixtureRoot,
      }),
    ).rejects.toThrow("inside live");

    const antigravityTmp = NodePath.join(liveUserdata, "antigravity-tmp");
    const processTmpDir = NodePath.join(antigravityTmp, "abc123", "run-1");
    const runFixture = NodePath.join(processTmpDir, "fixture");
    await NodeFSP.mkdir(runFixture, { recursive: true });
    const escape = NodePath.join(runFixture, "escape.sqlite");
    await NodeFSP.symlink(NodePath.join(liveUserdata, "statev2.sqlite"), escape, "file");
    const liveNested = NodePath.join(liveUserdata, "nested");
    await NodeFSP.mkdir(liveNested);
    const linkedTmpDir = NodePath.join(antigravityTmp, "linked");
    await NodeFSP.symlink(liveNested, linkedTmpDir, "dir");
    await NodeFSP.symlink(liveNested, NodePath.join(runFixture, "nested-alias"), "dir");
    const relativeEscape = NodePath.join(runFixture, "relative-escape.sqlite");
    await NodeFSP.symlink("nested-alias/../statev2.sqlite", relativeEscape, "file");
    const runDb = NodePath.join(runFixture, "statev2.sqlite");
    const runOptions = { liveUserdata, fixtureRoot: runFixture, processTmpDir };

    await expect(assertIsolatedTestDbPath(runDb, runOptions)).resolves.toBeUndefined();
    for (const filename of [
      liveUserdata,
      processTmpDir,
      escape,
      relativeEscape,
      NodePath.join(liveUserdata, "statev2.sqlite"),
      NodePath.join(liveNested, "statev2.sqlite"),
      NodePath.join(antigravityTmp, "other", "statev2.sqlite"),
    ]) {
      await expect(assertIsolatedTestDbPath(filename, runOptions)).rejects.toThrow("inside live");
    }
    for (const unsafeTmpDir of [liveUserdata, antigravityTmp]) {
      await expect(
        assertIsolatedTestDbPath(runDb, { ...runOptions, processTmpDir: unsafeTmpDir }),
      ).rejects.toThrow("inside live");
    }
    await expect(
      assertIsolatedTestDbPath(NodePath.join(linkedTmpDir, "statev2.sqlite"), {
        liveUserdata,
        processTmpDir: linkedTmpDir,
      }),
    ).rejects.toThrow("inside live");
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});
