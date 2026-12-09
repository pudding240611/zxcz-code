import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Resolve from process.cwd() (expected: packages/contracts) so clients/macos stays outside pnpm globs.
const contractsDir = process.cwd();
const OpenRpc = (await import(
  NodeURL.pathToFileURL(NodePath.join(contractsDir, "node_modules/effect/dist/rpc/OpenRpc.js")).href
)) as typeof import("../../../packages/contracts/node_modules/effect/dist/rpc/OpenRpc.d.ts");
const { ORCHESTRATION_V2_WS_METHODS, WS_METHODS, WsRpcGroup } = await import(
  NodeURL.pathToFileURL(NodePath.join(contractsDir, "src/index.ts")).href
);

/**
 * Curated 48-method wire surface used by the native macOS client (Phases 0–3).
 * Keep this list intentional so upstream churn outside our surface produces zero drift noise.
 */
const MACOS_CLIENT_METHODS = new Set<string>([
  // T0: connect & config
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.serverProbe,
  WS_METHODS.serverGetConfig,
  // T1: sidebar & threads
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.searchThreads,
  ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  // T2: thread detail & streaming
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.getTurnItem,
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
  // T3: act & attachments
  ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  ORCHESTRATION_V2_WS_METHODS.launchThread,
  WS_METHODS.attachmentsCreateUploadUrl,
  WS_METHODS.attachmentsDelete,
  WS_METHODS.assetsCreateUrl,
  // T4: diffs & VCS
  ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
  ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
  WS_METHODS.subscribeVcsStatus,
  WS_METHODS.vcsRefreshStatus,
  WS_METHODS.reviewGetDiffPreview,
  WS_METHODS.reviewGetDiffFileContents,
  WS_METHODS.gitRunStackedAction,
  // T5: personal ops (Dispatch, WebCodex, Quota, Host telemetry)
  WS_METHODS.optimizationProposalsList,
  WS_METHODS.optimizationProposalsGet,
  WS_METHODS.optimizationProposalsTriage,
  WS_METHODS.optimizationProposalsHandoff,
  WS_METHODS.workflowsSubscribe,
  WS_METHODS.workflowsCounts,
  WS_METHODS.upstreamRadarListSources,
  WS_METHODS.upstreamRadarScan,
  WS_METHODS.memoryConsolidate,
  WS_METHODS.remoteWorkspaceGetStatus,
  WS_METHODS.remoteWorkspaceListProjectJobs,
  WS_METHODS.remoteWorkspaceHubStatus,
  WS_METHODS.remoteWorkspaceHubListRunnersAndProjects,
  WS_METHODS.remoteWorkspaceHubStart,
  WS_METHODS.remoteWorkspaceHubStop,
  WS_METHODS.remoteWorkspaceHubRestart,
  WS_METHODS.serverGetUsageSummary,
  WS_METHODS.subscribeResourceTelemetry,
  WS_METHODS.serverGetHostResources,
  // T6: terminal (Phase 3)
  WS_METHODS.terminalAttach,
  WS_METHODS.terminalWrite,
  WS_METHODS.terminalResize,
  WS_METHODS.terminalClose,
  WS_METHODS.subscribeTerminalMetadata,
]);

const sha256 = (value: unknown): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex")
    .slice(0, 16);

const fullSpec = OpenRpc.fromRpcGroup(WsRpcGroup, {
  info: {
    title: "zxcz Code macOS Native Client Wire Subset",
    version: "2.0.0",
  },
});

const selectedMethods = fullSpec.methods
  .filter((method) => MACOS_CLIENT_METHODS.has(method.name))
  .toSorted((a, b) => a.name.localeCompare(b.name));

const missing = [...MACOS_CLIENT_METHODS].filter(
  (name) => !selectedMethods.some((method) => method.name === name),
);
if (missing.length > 0) {
  throw new Error(`Missing expected RPC methods in WsRpcGroup: ${missing.join(", ")}`);
}

const dumpFullIdx = process.argv.indexOf("--dump-full");
if (dumpFullIdx !== -1) {
  const dumpPath = process.argv[dumpFullIdx + 1];
  if (!dumpPath) throw new Error("--dump-full requires an output path");
  NodeFS.writeFileSync(
    dumpPath,
    `${JSON.stringify({ ...fullSpec, methods: selectedMethods }, null, 2)}\n`,
    "utf8",
  );
  console.log(`Wrote full OpenRPC JSON to ${dumpPath}`);
}

const manifest = {
  openrpc: fullSpec.openrpc,
  protocolVersion: 2,
  methodCount: selectedMethods.length,
  methods: selectedMethods.map((method) => {
    const rec = method as unknown as Record<string, unknown>;
    return {
      name: method.name,
      stream: Boolean(rec["x-effect-stream"]),
      paramsHash: sha256(method.params),
      resultHash: sha256(method.result),
      streamHash: rec["x-effect-stream"] ? sha256(rec["x-effect-stream"]) : null,
      errorsHash: sha256(method.errors),
    };
  }),
};

const outPath = NodePath.resolve(import.meta.dirname, "wire.manifest.json");
const rendered = `${JSON.stringify(manifest, null, 2)}\n`;

if (process.argv.includes("--check")) {
  const existing = NodeFS.existsSync(outPath) ? NodeFS.readFileSync(outPath, "utf8") : "";
  if (existing !== rendered) {
    console.error(
      `Wire contract drift detected in ${outPath}. Re-run dump-wire-schema.ts and inspect changed methods.`,
    );
    process.exit(1);
  }
  console.log(`wire.manifest.json is up to date (${selectedMethods.length} methods).`);
} else {
  NodeFS.writeFileSync(outPath, rendered, "utf8");
  console.log(`Wrote ${outPath} (${selectedMethods.length} methods).`);
}
