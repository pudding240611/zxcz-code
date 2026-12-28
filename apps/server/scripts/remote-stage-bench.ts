#!/usr/bin/env node
// @effect-diagnostics globalFetch:off globalJsonInEffect:off - Raw MCP wire verifier measures exact HTTP latency and payload bytes.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { remoteWorkspaceBindingFile } from "../src/auth/serverInternalPaths.ts";
import { ServerConfig } from "../src/config.ts";
import { normalizedBinding } from "../src/workspace/RemoteBinding.ts";
import {
  readRemoteDiffPreviewIfRemote,
  readRemoteLocalStatusIfRemote,
} from "../src/workspace/RemoteGitAdapter.ts";
import {
  buildZxczMcpHeaders,
  parseZxczV1InitCapabilities,
  type ZxczMcpHeaderProtocol,
} from "../src/workspace/RemotePolicy.ts";

const DEFAULT_ENDPOINT = "http://127.0.0.1:18481/mcp";
const PROTECTED_PROD_PORTS = new Set([18480, 3773]);
const MODE_LITERALS = ["full", "bench"] as const;
const SamplesSchema = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(3),
);
const NonNegativeNumberSchema = Schema.FiniteFromString.check(Schema.isGreaterThanOrEqualTo(0));
const NonNegativeIntSchema = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
const textEncoder = new TextEncoder();

const BenchLatencyEntrySchema = Schema.Struct({
  samples: Schema.Number,
  p50Ms: Schema.Number,
  p95Ms: Schema.Number,
  minMs: Schema.Number,
  maxMs: Schema.Number,
  avgBytes: Schema.Number,
  totalBytes: Schema.optional(Schema.Number),
  rpcCount: Schema.optional(Schema.Number),
});

const BenchBaselineSchema = Schema.fromJsonString(
  Schema.Struct({
    latency: Schema.Record(Schema.String, BenchLatencyEntrySchema),
  }),
);
const decodeBenchBaseline = Schema.decodeUnknownEffect(BenchBaselineSchema);

export class RemoteStageBenchError extends Schema.TaggedError<RemoteStageBenchError>()(
  "RemoteStageBenchError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface RemoteStageBenchThresholds {
  readonly maxP95RegressionPct: number;
  readonly maxBytesRegressionPct: number;
  readonly maxRpcIncrease: number;
  readonly minBaselineMs: number;
  readonly minBaselineBytes: number;
}

export const DEFAULT_BENCH_THRESHOLDS: RemoteStageBenchThresholds = {
  maxP95RegressionPct: 25,
  maxBytesRegressionPct: 25,
  maxRpcIncrease: 0,
  minBaselineMs: 15,
  minBaselineBytes: 512,
};

export interface RemoteStageBenchConfig {
  readonly endpoint: string;
  readonly project: string;
  readonly tokenFile: string;
  readonly mode: (typeof MODE_LITERALS)[number];
  readonly samples: number;
  readonly probeFile: string;
  readonly searchPattern: string;
  readonly ordinaryCommit?: string | undefined;
  readonly mergeCommit?: string | undefined;
  readonly mergeParent?: string | undefined;
  readonly baselinePath?: string | undefined;
  readonly thresholds?: Partial<RemoteStageBenchThresholds> | undefined;
  readonly outJson?: string | undefined;
  readonly allowNonStage?: boolean | undefined;
  readonly transport?: typeof fetch | undefined;
}

export interface RemoteStageBenchLatency {
  readonly samples: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly avgBytes: number;
  readonly totalBytes: number;
  readonly rpcCount: number;
}

export interface RemoteStageBenchRegression {
  readonly scenario: string;
  readonly metric: "p95Ms" | "avgBytes" | "rpcCount";
  readonly baseline: number;
  readonly current: number;
  readonly deltaPct?: number | undefined;
  readonly limit: number;
}

export interface RemoteStageBenchComparison {
  readonly regressions: ReadonlyArray<RemoteStageBenchRegression>;
  readonly newScenarios: ReadonlyArray<string>;
  readonly missingScenarios: ReadonlyArray<string>;
}

export interface RemoteStageBenchReport {
  readonly endpoint: string;
  readonly project: string;
  readonly mode: (typeof MODE_LITERALS)[number];
  readonly suites: Record<
    string,
    { readonly ok: boolean; readonly detail?: string; readonly error?: string }
  >;
  readonly latency: Record<string, RemoteStageBenchLatency>;
  readonly regressions: ReadonlyArray<RemoteStageBenchRegression>;
  readonly failures: ReadonlyArray<{ readonly name: string; readonly error: string }>;
}

export function compareBenchBaseline(
  current: Readonly<Record<string, RemoteStageBenchLatency>>,
  baseline: Readonly<Record<string, typeof BenchLatencyEntrySchema.Type>>,
  overrides?: Partial<RemoteStageBenchThresholds>,
): RemoteStageBenchComparison {
  const limits: RemoteStageBenchThresholds = { ...DEFAULT_BENCH_THRESHOLDS, ...overrides };
  const regressions: RemoteStageBenchRegression[] = [];
  const newScenarios: string[] = [];
  const missingScenarios: string[] = [];

  for (const scenario of Object.keys(current)) {
    const cur = current[scenario]!;
    const base = baseline[scenario];
    if (!base) {
      newScenarios.push(scenario);
      continue;
    }
    if (
      cur.samples >= 10 &&
      base.samples >= 10 &&
      base.p95Ms >= limits.minBaselineMs &&
      base.p95Ms > 0
    ) {
      const pct = Math.round(((cur.p95Ms - base.p95Ms) / base.p95Ms) * 1000) / 10;
      if (pct > limits.maxP95RegressionPct) {
        regressions.push({
          scenario,
          metric: "p95Ms",
          baseline: base.p95Ms,
          current: cur.p95Ms,
          deltaPct: pct,
          limit: limits.maxP95RegressionPct,
        });
      }
    }
    if (base.avgBytes >= limits.minBaselineBytes && base.avgBytes > 0) {
      const pct = Math.round(((cur.avgBytes - base.avgBytes) / base.avgBytes) * 1000) / 10;
      if (pct > limits.maxBytesRegressionPct) {
        regressions.push({
          scenario,
          metric: "avgBytes",
          baseline: base.avgBytes,
          current: cur.avgBytes,
          deltaPct: pct,
          limit: limits.maxBytesRegressionPct,
        });
      }
    }
    if (typeof base.rpcCount === "number" && cur.rpcCount - base.rpcCount > limits.maxRpcIncrease) {
      regressions.push({
        scenario,
        metric: "rpcCount",
        baseline: base.rpcCount,
        current: cur.rpcCount,
        limit: limits.maxRpcIncrease,
      });
    }
  }

  for (const scenario of Object.keys(baseline)) {
    if (!Object.hasOwn(current, scenario)) {
      missingScenarios.push(scenario);
    }
  }
  return { regressions, newScenarios, missingScenarios };
}

interface McpWireResponse {
  readonly status: number;
  readonly ms: number;
  readonly bytes: number;
  readonly rpcs?: number | undefined;
  readonly error: boolean;
  readonly payload?: Record<string, unknown> | undefined;
}

interface StructuredEnvelope {
  readonly success?: boolean;
  readonly output?: Record<string, unknown>;
  readonly error?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function getStructured(res: McpWireResponse): StructuredEnvelope | undefined {
  const result = asRecord(res.payload?.result);
  return asRecord(result?.structuredContent) as StructuredEnvelope | undefined;
}

function getTextContent(res: McpWireResponse): string {
  const result = asRecord(res.payload?.result);
  const content = Array.isArray(result?.content) ? result.content : [];
  const first = asRecord(content[0]);
  return typeof first?.text === "string" ? first.text : "";
}

function percentile(values: ReadonlyArray<number>, p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 10) / 10;
}

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new RemoteStageBenchError({ reason: message });
  }
}

function utf8Bytes(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function parseEndpointPort(endpoint: string): number | undefined {
  try {
    const parsed = new URL(endpoint);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === "https:" ? 443 : parsed.protocol === "http:" ? 80 : undefined;
  } catch {
    return undefined;
  }
}

function deriveStageBinding(endpoint: string, remoteProject: string) {
  const parts = remoteProject.split(":");
  const runnerId = parts[0] === "agent" && parts.length === 3 ? parts[1]! : "";
  return normalizedBinding({
    workspaceKind: "remote",
    backend: "mcp",
    mcpEndpoint: endpoint,
    remoteProject,
    runnerId,
    access: "read-only",
  });
}

async function createSession(
  endpoint: string,
  token: string,
  options: {
    readonly remoteProject?: string | undefined;
    readonly transport?: typeof fetch | undefined;
    readonly overrideHeaders?: Readonly<Record<string, string>> | undefined;
  } = {},
) {
  const transportFn = options.transport ?? fetch;
  let reqId = 0;
  let sessionId: string | undefined;
  let headerProtocol: ZxczMcpHeaderProtocol = "dual";

  const post = async (
    method: string,
    params: unknown,
    notify = false,
    customHeaders: Readonly<Record<string, string>> = {},
  ): Promise<McpWireResponse> => {
    const id = ++reqId;
    const t0 = performance.now();
    const mcpHeaders = buildZxczMcpHeaders({
      mode: method === "initialize" ? "dual" : headerProtocol,
      includeProject: method === "initialize",
      remoteProject: options.remoteProject,
    });
    const res = await transportFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        ...mcpHeaders,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        ...options.overrideHeaders,
        ...customHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(notify ? {} : { id }), method, params }),
    });
    const text = await res.text();
    const ms = performance.now() - t0;
    const bytes = utf8Bytes(text);
    if (!res.ok) {
      return { status: res.status, ms, bytes, error: true };
    }
    const nextSessionId = res.headers.get("mcp-session-id") ?? undefined;
    if (notify) {
      return { status: res.status, ms, bytes, error: false };
    }
    const contentType = res.headers.get("content-type") ?? "";
    let payload: Record<string, unknown> | undefined;
    if (contentType.includes("text/event-stream")) {
      const blocks = text.replace(/\r\n/g, "\n").split("\n\n");
      for (const block of blocks) {
        const dataLines = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => (line.startsWith("data: ") ? line.slice(6) : line.slice(5)));
        if (dataLines.length === 0) continue;
        const parsed = asRecord(JSON.parse(dataLines.join("\n")));
        if (parsed?.id === id) {
          payload = parsed;
          break;
        }
      }
    } else {
      payload = asRecord(JSON.parse(text));
    }
    if (method === "initialize" && !payload?.error) {
      sessionId = nextSessionId;
      const result = asRecord(payload?.result);
      headerProtocol =
        (result ? parseZxczV1InitCapabilities(result)?.headerProtocol : undefined) ?? "dual";
    }
    return { status: res.status, ms, bytes, error: Boolean(payload?.error), payload };
  };

  const init = await post("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "remote-stage-bench", version: "1" },
  });
  if (init.error) {
    return { init, tools: undefined, post };
  }
  await post("notifications/initialized", {}, true);
  const tools = await post("tools/list", {});
  return { init, tools, post };
}

function getAdmissionSeq(init: McpWireResponse): number | undefined {
  const result = asRecord(init.payload?.result);
  const capabilities = asRecord(result?.capabilities);
  const experimental = asRecord(capabilities?.experimental);
  const zxcz = asRecord(experimental?.zxcz);
  const seq = zxcz?.current_admission_seq;
  return typeof seq === "number" && Number.isSafeInteger(seq) ? seq : undefined;
}

export const runRemoteStageBench = Effect.fn("RemoteStageBench.run")(function* (
  config: RemoteStageBenchConfig,
) {
  const endpointPort = parseEndpointPort(config.endpoint);
  if (endpointPort !== undefined && PROTECTED_PROD_PORTS.has(endpointPort)) {
    return yield* new RemoteStageBenchError({
      reason: `Unconditionally refusing stage benchmark against protected production port ${endpointPort}.`,
    });
  }
  const validatedBinding = deriveStageBinding(config.endpoint, config.project);
  if (!validatedBinding) {
    return yield* new RemoteStageBenchError({
      reason: `Endpoint '${config.endpoint}' and project '${config.project}' must form a valid loopback zxcz-v1 remote binding.`,
    });
  }
  if (!config.allowNonStage && !/(?:stage|smoke)/i.test(config.project)) {
    return yield* new RemoteStageBenchError({
      reason: `Refusing to run mutating stage probes against non-stage project '${config.project}' without --allow-non-stage.`,
    });
  }
  if (config.baselinePath && config.samples < 10) {
    return yield* new RemoteStageBenchError({
      reason: `--baseline requires --samples >= 10 (got ${config.samples}) so P95 is statistically distinct from max.`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const token = (yield* fs.readFileString(config.tokenFile).pipe(
    Effect.mapError(
      (cause) =>
        new RemoteStageBenchError({
          reason: `Failed to read token file ${config.tokenFile}: ${String(cause)}`,
        }),
    ),
  )).trim();
  if (token.length === 0) {
    return yield* new RemoteStageBenchError({
      reason: `Token file ${config.tokenFile} is empty.`,
    });
  }

  let baselineLatency: Record<string, typeof BenchLatencyEntrySchema.Type> | undefined;
  if (config.baselinePath) {
    const rawBaseline = yield* fs.readFileString(config.baselinePath).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteStageBenchError({
            reason: `Failed to read baseline file ${config.baselinePath}: ${String(cause)}`,
          }),
      ),
    );
    const decoded = yield* decodeBenchBaseline(rawBaseline).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteStageBenchError({
            reason: `Invalid baseline JSON in ${config.baselinePath}: ${String(cause)}`,
          }),
      ),
    );
    baselineLatency = decoded.latency;
  }

  const logs: Array<{ readonly level: "info" | "error"; readonly message: string }> = [];
  let fenceSeq = 0;
  const nextFenceId = (label: string) =>
    `zxcz_${label}_${Math.trunc(performance.timeOrigin)}_${Math.trunc(performance.now() * 1000)}_${++fenceSeq}`;
  const isBenchError = Schema.is(RemoteStageBenchError);

  const measureGitAdapter = Effect.scoped(
    Effect.gen(function* () {
      const tempRoot = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-stage-bench-git-" }),
      );
      const projectId = "stage-bench-git";
      const placeholder = path.join(tempRoot, ".zxcz-remote", projectId);
      yield* fs.makeDirectory(placeholder, { recursive: true });
      yield* fs.chmod(placeholder, 0o555);
      const testLayer = ServerConfig.layerTest(tempRoot, tempRoot).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      return yield* Effect.gen(function* () {
        const serverCfg = yield* ServerConfig;
        const secretsDir = path.join(serverCfg.stateDir, "secrets");
        yield* fs.makeDirectory(secretsDir, { recursive: true });
        const tokenPath = path.join(secretsDir, `workspace-${projectId}.token`);
        yield* fs.writeFileString(tokenPath, `${token}\n`);
        yield* fs.chmod(tokenPath, 0o600);
        const bindingsPath = path.join(serverCfg.stateDir, remoteWorkspaceBindingFile);
        yield* fs.makeDirectory(path.dirname(bindingsPath), { recursive: true });
        yield* fs.writeFileString(
          bindingsPath,
          JSON.stringify({ projects: { [projectId]: validatedBinding } }),
        );
        yield* fs.chmod(bindingsPath, 0o600);

        const baseFetch = config.transport ?? fetch;
        let stepRpcs = 0;
        let stepBytes = 0;
        const makeMeteredTransport = (): typeof fetch => async (url, init) => {
          stepRpcs += 1;
          const res = await baseFetch(url, init);
          const cloned = res.clone();
          const bodyText = await cloned.text().catch(() => "");
          stepBytes += utf8Bytes(bodyText);
          return res;
        };

        const runMetered = Effect.fnUntraced(function* <A, E>(
          eff: (transport: typeof fetch) => Effect.Effect<A, E>,
          transport: typeof fetch,
        ) {
          stepRpcs = 0;
          stepBytes = 0;
          const t0 = performance.now();
          yield* eff(transport);
          return {
            ms: performance.now() - t0,
            bytes: stepBytes,
            rpcs: stepRpcs,
          };
        });

        // 1. Cold status (fresh transport, pooled session cold start).
        const coldTransport = makeMeteredTransport();
        const coldSample = yield* runMetered(
          (t) =>
            readRemoteLocalStatusIfRemote(placeholder, {
              transport: t,
              enableSessionPool: true,
            }),
          coldTransport,
        );

        // 2. Warm pooled status & diff refresh (1 uncounted warm-up so rpcCount stays exact).
        const warmTransport = makeMeteredTransport();
        yield* readRemoteLocalStatusIfRemote(placeholder, {
          transport: warmTransport,
          enableSessionPool: true,
        });
        const statusSamples: Array<{ ms: number; bytes: number; rpcs: number }> = [];
        const diffSamples: Array<{ ms: number; bytes: number; rpcs: number }> = [];
        for (let i = 0; i < config.samples; i += 1) {
          statusSamples.push(
            yield* runMetered(
              (t) =>
                readRemoteLocalStatusIfRemote(placeholder, {
                  transport: t,
                  enableSessionPool: true,
                }),
              warmTransport,
            ),
          );
          diffSamples.push(
            yield* runMetered(
              (t) =>
                readRemoteDiffPreviewIfRemote(
                  { cwd: placeholder, sourceKind: "working-tree", metadataOnly: true },
                  { transport: t, enableSessionPool: true },
                ),
              warmTransport,
            ),
          );
        }
        return { coldSample, statusSamples, diffSamples };
      }).pipe(
        Effect.provide(testLayer),
        Effect.ensuring(fs.chmod(placeholder, 0o700).pipe(Effect.ignore)),
      );
    }).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteStageBenchError({
            reason: `RemoteGitAdapter benchmark failed: ${String(cause)}`,
          }),
      ),
    ),
  );

  const report = yield* Effect.tryPromise({
    try: async (): Promise<RemoteStageBenchReport> => {
      const suites: Record<
        string,
        { readonly ok: boolean; readonly detail?: string; readonly error?: string }
      > = {};
      const latency: Record<string, RemoteStageBenchLatency> = {};
      const failures: Array<{ readonly name: string; readonly error: string }> = [];

      const recordCheck = async (name: string, fn: () => Promise<string>) => {
        try {
          const detail = await fn();
          suites[name] = { ok: true, detail };
          logs.push({ level: "info", message: `PASS  ${name} — ${detail}` });
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          suites[name] = { ok: false, error };
          failures.push({ name, error });
          logs.push({ level: "error", message: `FAIL  ${name} — ${error}` });
        }
      };

      const sess = await createSession(config.endpoint, token, {
        remoteProject: config.project,
        transport: config.transport,
      });
      const call = (name: string, args: Readonly<Record<string, unknown>> = {}) =>
        sess.post("tools/call", { name, arguments: { project: config.project, ...args } });

      if (config.mode === "full") {
        await recordCheck("suite1.handshake_zxcz_v1", async () => {
          assertCondition(!sess.init.error, `initialize failed with HTTP ${sess.init.status}`);
          const zxcz = asRecord(
            asRecord(asRecord(asRecord(sess.init.payload?.result)?.capabilities)?.experimental)
              ?.zxcz,
          );
          assertCondition(zxcz?.surface === "zxcz-v1", "missing capabilities.experimental.zxcz");
          const seq = getAdmissionSeq(sess.init);
          assertCondition(seq !== undefined, "missing safe integer current_admission_seq");
          const rawTools = asRecord(sess.tools?.payload?.result)?.tools;
          const names = Array.isArray(rawTools)
            ? rawTools
                .map((tool) => asRecord(tool)?.name)
                .filter((name): name is string => typeof name === "string")
            : [];
          assertCondition(!names.includes("call_runtime_tool"), "unexpected call_runtime_tool");
          assertCondition(!names.includes("read_tool_manifest"), "unexpected read_tool_manifest");
          for (const required of [
            "apply_patch",
            "run_shell",
            "stop_job",
            "observe_jobs",
            "list_jobs",
            "fence_execution_requests",
            "review_changes",
            "read_workspace_changes",
            "read_git_log",
            "read_git_blob",
          ]) {
            assertCondition(names.includes(required), `missing direct tool ${required}`);
          }
          return `seq=${seq}, tools=${names.length}, hasCallRuntimeTool=false`;
        });

        await recordCheck("suite1.auth_and_boundary_fail_closed", async () => {
          const badTok = await createSession(config.endpoint, "invalid-stage-probe-token", {
            remoteProject: config.project,
            transport: config.transport,
          });
          assertCondition(
            badTok.init.status === 401 || badTok.init.status === 403 || badTok.init.error,
            `bad token unexpectedly returned ${badTok.init.status}`,
          );
          const badOrigin = await sess.post("tools/list", {}, false, {
            Origin: "https://evil.example",
          });
          assertCondition(
            badOrigin.status === 400 || badOrigin.status === 403 || badOrigin.error,
            `bad Origin unexpectedly returned ${badOrigin.status}`,
          );
          const crossProject = await sess.post("tools/call", {
            name: "list_project_files",
            arguments: { project: "agent:other:repo" },
          });
          assertCondition(
            crossProject.error || getStructured(crossProject)?.success === false,
            "cross-project selector was accepted",
          );
          const traversal = await call("read_files", { items: [{ path: "../../etc/passwd" }] });
          const travOutput = asRecord(getStructured(traversal)?.output);
          const travItems = Array.isArray(travOutput?.items) ? travOutput.items : [];
          assertCondition(
            traversal.error ||
              getStructured(traversal)?.success === false ||
              asRecord(travItems[0])?.success === false,
            "traversal read was accepted",
          );
          const listRes = await call("list_project_files", { path: "." });
          const listText = getTextContent(listRes);
          assertCondition(
            !listText.includes("/home/"),
            "host path marker leaked in list_project_files text output",
          );
          return `badTok=${badTok.init.status}, badOrigin=${badOrigin.status}, noHomeLeak=true`;
        });

        await recordCheck("suite2.file_rw_and_stale_revision", async () => {
          const probePath = ".zxcz_stage_probe.txt";
          await call("run_shell", { command: `rm -f ${probePath}` });
          const w1 = await call("write_project_file", { path: probePath, content: "hello-v1\n" });
          assertCondition(getStructured(w1)?.success === true, "write_project_file failed");
          const r1 = await call("read_files", { items: [{ path: probePath }] });
          const r1Items = asRecord(getStructured(r1)?.output)?.items;
          const firstItem = Array.isArray(r1Items) ? asRecord(r1Items[0]) : undefined;
          const firstOut = asRecord(firstItem?.output);
          assertCondition(
            firstItem?.success === true &&
              typeof firstOut?.text === "string" &&
              firstOut.text.includes("hello-v1"),
            "read_files content mismatch",
          );
          const rev = firstOut.read_revision;
          assertCondition(
            typeof rev === "number" && Number.isSafeInteger(rev),
            "missing safe integer read_revision",
          );
          const list = await call("list_project_files", { path: "." });
          assertCondition(getStructured(list)?.success === true, "list_project_files failed");
          const overview = await call("read_project_overview", {});
          assertCondition(
            getStructured(overview)?.success === true,
            "read_project_overview failed",
          );
          const search = await call("search_project_texts", {
            queries: [{ pattern: config.searchPattern }],
          });
          assertCondition(getStructured(search)?.success === true, "search_project_texts failed");
          const e1 = await call("edit_project_files", {
            changes: [
              {
                path: probePath,
                expected_read_revision: rev,
                edits: [{ old_text: "hello-v1", new_text: "hello-v2" }],
              },
            ],
          });
          assertCondition(getStructured(e1)?.success === true, "edit_project_files failed");
          const stale = await call("edit_project_files", {
            changes: [
              {
                path: probePath,
                expected_read_revision: rev,
                edits: [{ old_text: "hello-v2", new_text: "should-fail" }],
              },
            ],
          });
          assertCondition(
            getStructured(stale)?.success === false,
            "stale read_revision edit must fail closed",
          );
          const patch = await call("apply_patch", {
            patch: `*** Begin Patch\n*** Update File: ${probePath}\n@@\n-hello-v2\n+hello-v3\n*** End Patch\n`,
          });
          assertCondition(getStructured(patch)?.success === true, "apply_patch failed");
          await call("run_shell", { command: `rm -f ${probePath}` });
          return `rev=${rev}, staleRejected=true`;
        });

        await recordCheck("suite3.exec_jobs_stop_and_tombstone_fence", async () => {
          const okRun = await call("run_shell", { command: "printf 'zxcz-ok\\n'" });
          const okSc = getStructured(okRun);
          assertCondition(
            okSc?.success === true && asRecord(okSc.output)?.terminal === true,
            "sync run_shell exit 0 failed",
          );
          const failRun = await call("run_shell", { command: "exit 7" });
          const failSc = getStructured(failRun);
          assertCondition(
            asRecord(failSc?.output)?.exit_code === 7 || failSc?.success === false,
            "sync run_shell non-zero failed",
          );
          const procRun = await call("run_process", { executable: "uname", args: ["-s"] });
          assertCondition(getStructured(procRun)?.success === true, "run_process failed");
          const seqBefore =
            (typeof asRecord(getStructured(procRun)?.output)?.current_admission_seq === "number"
              ? (asRecord(getStructured(procRun)?.output)?.current_admission_seq as number)
              : undefined) ??
            getAdmissionSeq(sess.init) ??
            0;
          const fenceId = nextFenceId("fence_probe");
          const fenceRes = await call("fence_execution_requests", {
            items: [{ client_request_id: fenceId, sent_after_seq: seqBefore }],
          });
          const fenceItems = asRecord(getStructured(fenceRes)?.output)?.items;
          const fenceStatus = Array.isArray(fenceItems)
            ? asRecord(fenceItems[0])?.status
            : undefined;
          assertCondition(
            fenceStatus === "fenced_not_admitted",
            `expected fenced_not_admitted, got ${String(fenceStatus)}`,
          );
          const late = await call("run_shell", {
            command: "touch .zxcz_should_not_exist",
            client_request_id: fenceId,
            sent_after_seq: seqBefore,
          });
          assertCondition(
            late.error || getStructured(late)?.success === false,
            "late request after tombstone was not rejected",
          );
          const bg = await call("run_shell", {
            command: "sleep 30",
            sync_wait_secs: 1,
            timeout_secs: 60,
          });
          const bgJobId = asRecord(getStructured(bg)?.output)?.job_id;
          assertCondition(typeof bgJobId === "string" && bgJobId.length > 0, "missing job_id");
          const active = await call("list_jobs", { status: "active", limit: 100 });
          const activeJobs = asRecord(getStructured(active)?.output)?.jobs;
          assertCondition(
            Array.isArray(activeJobs) &&
              activeJobs.some((job) => asRecord(job)?.job_id === bgJobId),
            "background job missing from list_jobs(active)",
          );
          const stopRes = await call("stop_job", { job_id: bgJobId, confirm: true });
          assertCondition(getStructured(stopRes)?.success === true, "stop_job failed");
          const obs = await sess.post("tools/call", {
            name: "observe_jobs",
            arguments: { items: [{ job_id: bgJobId }], wait_secs: 10, wake_on: "all_terminal" },
          });
          const obsItems = asRecord(getStructured(obs)?.output)?.items;
          const obsOut = Array.isArray(obsItems)
            ? asRecord(asRecord(obsItems[0])?.output)
            : undefined;
          assertCondition(obsOut?.terminal === true, "stopped job did not reach terminal state");
          return `bg=${bgJobId}, tombstone=${fenceStatus}, stopped=${String(obsOut.lifecycle)}`;
        });

        await recordCheck("suite4.git_log_review_and_blob", async () => {
          const gs = await call("get_git_status", {});
          assertCondition(getStructured(gs)?.success === true, "get_git_status failed");
          const wc = await call("read_workspace_changes", {});
          assertCondition(getStructured(wc)?.success === true, "read_workspace_changes failed");
          const log = await call("read_git_log", { limit: 10, first_parent: true });
          const commits = asRecord(getStructured(log)?.output)?.commits;
          assertCondition(Array.isArray(commits) && commits.length > 0, "read_git_log empty");
          const firstCommit = asRecord(commits[0]);
          assertCondition(Array.isArray(firstCommit?.parents), "missing parents array");
          const headHash =
            typeof firstCommit.hash === "string" ? firstCommit.hash : String(firstCommit.commit);
          assertCondition(headHash.length === 40, "expected 40-char commit hash");
          const ordinary =
            config.ordinaryCommit ??
            commits
              .map((entry) => asRecord(entry))
              .find((entry) => Array.isArray(entry?.parents) && entry.parents.length === 1)?.hash;
          if (typeof ordinary === "string") {
            const revOrdinary = await call("review_changes", {
              scope: { kind: "commit", commit: ordinary },
            });
            assertCondition(
              getStructured(revOrdinary)?.success === true,
              "review_changes(ordinary commit) failed",
            );
          }
          const blob = await call("read_git_blob", {
            commit: "HEAD",
            path: config.probeFile,
            max_result_bytes: 65536,
          });
          assertCondition(getStructured(blob)?.success === true, "read_git_blob(HEAD) failed");
          const badBlob = await call("read_git_blob", {
            commit: "HEAD",
            path: "../secret",
            max_result_bytes: 65536,
          });
          assertCondition(
            badBlob.error || getStructured(badBlob)?.success === false,
            "traversal read_git_blob was accepted",
          );
          let mergeSummary = "";
          if (config.mergeCommit) {
            const missingPolicy = await call("review_changes", {
              scope: { kind: "commit", commit: config.mergeCommit },
            });
            assertCondition(
              missingPolicy.error || getStructured(missingPolicy)?.success === false,
              "merge commit without parent_policy must fail closed",
            );
            const firstParent = await call("review_changes", {
              scope: {
                kind: "commit",
                commit: config.mergeCommit,
                parent_policy: "first_parent",
              },
            });
            assertCondition(
              getStructured(firstParent)?.success === true,
              "merge commit first_parent failed",
            );
            mergeSummary = ", mergePolicy=first_parent";
            if (config.mergeParent) {
              const exact = await call("review_changes", {
                scope: {
                  kind: "commit",
                  commit: config.mergeCommit,
                  parent_policy: "exact",
                  parent_commit: config.mergeParent,
                },
              });
              assertCondition(
                getStructured(exact)?.success === true,
                "merge commit exact policy failed",
              );
              mergeSummary += `+exact(${config.mergeParent.slice(0, 7)})`;
            }
          }
          return `head=${headHash.slice(0, 7)}, commits=${commits.length}${mergeSummary}`;
        });
      }

      const recordLatency = (
        name: string,
        sampleItems: ReadonlyArray<{
          readonly ms: number;
          readonly bytes: number;
          readonly rpcs: number;
        }>,
      ) => {
        const times = sampleItems.map((item) => item.ms);
        const bytesSum = sampleItems.reduce((acc, item) => acc + item.bytes, 0);
        const rpcsSum = sampleItems.reduce((acc, item) => acc + item.rpcs, 0);
        const count = Math.max(1, sampleItems.length);
        const stats: RemoteStageBenchLatency = {
          samples: sampleItems.length,
          p50Ms: percentile(times, 50),
          p95Ms: percentile(times, 95),
          minMs: Math.round(Math.min(...times) * 10) / 10,
          maxMs: Math.round(Math.max(...times) * 10) / 10,
          avgBytes: Math.round(bytesSum / count),
          totalBytes: Math.round(bytesSum),
          rpcCount: Math.round((rpcsSum / count) * 100) / 100,
        };
        latency[name] = stats;
        logs.push({
          level: "info",
          message: `BENCH ${name.padEnd(28)} p50=${stats.p50Ms}ms  p95=${stats.p95Ms}ms  rpcs=${stats.rpcCount}  avgBytes=${stats.avgBytes}`,
        });
      };

      const benchOp = async (name: string, fn: (index: number) => Promise<McpWireResponse>) => {
        const sampleItems: Array<{ ms: number; bytes: number; rpcs: number }> = [];
        for (let i = 0; i < config.samples; i += 1) {
          const res = await fn(i);
          sampleItems.push({ ms: res.ms, bytes: res.bytes, rpcs: res.rpcs ?? 1 });
        }
        recordLatency(name, sampleItems);
      };

      await benchOp("mcp.handshake_3rpc", async () => {
        const t0 = performance.now();
        const s = await createSession(config.endpoint, token, {
          remoteProject: config.project,
          transport: config.transport,
        });
        return {
          status: s.init.status,
          ms: performance.now() - t0,
          bytes: s.init.bytes + (s.tools?.bytes ?? 0),
          rpcs: 3,
          error: s.init.error,
        };
      });
      await benchOp("list_projects", () =>
        sess.post("tools/call", { name: "list_projects", arguments: {} }),
      );
      await benchOp("list_project_files", () => call("list_project_files", { path: "." }));
      await benchOp("read_files(probe)", () =>
        call("read_files", { items: [{ path: config.probeFile }] }),
      );
      await benchOp("search_project_texts", () =>
        call("search_project_texts", { queries: [{ pattern: config.searchPattern }] }),
      );

      const benchProbePath = ".zxcz_bench_probe.txt";
      try {
        await call("run_shell", { command: `rm -f ${benchProbePath}` });
        await call("write_project_file", { path: benchProbePath, content: "init\n" });
        const initRead = await call("read_files", { items: [{ path: benchProbePath }] });
        const initItems = asRecord(getStructured(initRead)?.output)?.items;
        let probeRev =
          Array.isArray(initItems) &&
          typeof asRecord(asRecord(initItems[0])?.output)?.read_revision === "number"
            ? (asRecord(asRecord(initItems[0])?.output)?.read_revision as number)
            : undefined;

        await benchOp("write_project_file(probe)", async (i) => {
          const res = await call("write_project_file", {
            path: benchProbePath,
            content: `bench-${i}\n`,
            ...(probeRev !== undefined
              ? { overwrite: true, expected_read_revision: probeRev }
              : {}),
          });
          const nextRev = asRecord(getStructured(res)?.output)?.read_revision;
          if (typeof nextRev === "number" && Number.isSafeInteger(nextRev)) {
            probeRev = nextRev;
          } else {
            const rr = await call("read_files", { items: [{ path: benchProbePath }] });
            const rrItems = asRecord(getStructured(rr)?.output)?.items;
            const fallbackRev = Array.isArray(rrItems)
              ? asRecord(asRecord(rrItems[0])?.output)?.read_revision
              : undefined;
            probeRev =
              typeof fallbackRev === "number" && Number.isSafeInteger(fallbackRev)
                ? fallbackRev
                : undefined;
          }
          return res;
        });

        await call("write_project_file", {
          path: benchProbePath,
          content: "patch-even\n",
          overwrite: true,
        });
        await benchOp("apply_patch(probe)", async (i) => {
          const from = i % 2 === 0 ? "patch-even" : "patch-odd";
          const to = i % 2 === 0 ? "patch-odd" : "patch-even";
          return call("apply_patch", {
            patch: `*** Begin Patch\n*** Update File: ${benchProbePath}\n@@\n-${from}\n+${to}\n*** End Patch\n`,
          });
        });
      } finally {
        await call("run_shell", { command: `rm -f ${benchProbePath}` }).catch(() => undefined);
      }

      await benchOp("get_git_status", () => call("get_git_status", {}));
      await benchOp("read_workspace_changes", () => call("read_workspace_changes", {}));
      await benchOp("read_git_log(10)", () =>
        call("read_git_log", { limit: 10, first_parent: true }),
      );
      await benchOp("review_changes(workspace)", () =>
        call("review_changes", { scope: { kind: "workspace" } }),
      );
      await benchOp("read_git_blob(HEAD)", () =>
        call("read_git_blob", { commit: "HEAD", path: config.probeFile, max_result_bytes: 65536 }),
      );
      await benchOp("run_shell(echo)", () => call("run_shell", { command: "echo bench" }));
      await benchOp("run_shell(multiline)", () =>
        call("run_shell", {
          command: 'sh -c \'for i in 1 2 3 4 5; do printf "line-%s\\n" "$i"; done\'',
        }),
      );
      await benchOp("run_process(uname)", () =>
        call("run_process", { executable: "uname", args: ["-s"] }),
      );
      const benchSeq = getAdmissionSeq(sess.init) ?? 0;
      await benchOp("fence_execution_requests", () =>
        call("fence_execution_requests", {
          items: [
            {
              client_request_id: nextFenceId("bench_fence"),
              sent_after_seq: benchSeq,
            },
          ],
        }),
      );

      return {
        endpoint: config.endpoint,
        project: config.project,
        mode: config.mode,
        suites,
        latency,
        regressions: [] as ReadonlyArray<RemoteStageBenchRegression>,
        failures,
      };
    },
    catch: (cause) =>
      isBenchError(cause)
        ? cause
        : new RemoteStageBenchError({ reason: `Stage benchmark failed: ${String(cause)}` }),
  });

  const gitBench = yield* measureGitAdapter;
  const recordAdapterStats = (
    name: string,
    items: ReadonlyArray<{ readonly ms: number; readonly bytes: number; readonly rpcs: number }>,
  ) => {
    const times = items.map((item) => item.ms);
    const bytesSum = items.reduce((acc, item) => acc + item.bytes, 0);
    const rpcsSum = items.reduce((acc, item) => acc + item.rpcs, 0);
    const count = Math.max(1, items.length);
    const stats: RemoteStageBenchLatency = {
      samples: items.length,
      p50Ms: percentile(times, 50),
      p95Ms: percentile(times, 95),
      minMs: Math.round(Math.min(...times) * 10) / 10,
      maxMs: Math.round(Math.max(...times) * 10) / 10,
      avgBytes: Math.round(bytesSum / count),
      totalBytes: Math.round(bytesSum),
      rpcCount: Math.round((rpcsSum / count) * 100) / 100,
    };
    report.latency[name] = stats;
    logs.push({
      level: "info",
      message: `BENCH ${name.padEnd(28)} p50=${stats.p50Ms}ms  p95=${stats.p95Ms}ms  rpcs=${stats.rpcCount}  avgBytes=${stats.avgBytes}`,
    });
  };
  recordAdapterStats("git_adapter.status_cold", [gitBench.coldSample]);
  recordAdapterStats("git_adapter.status_refresh", gitBench.statusSamples);
  recordAdapterStats("git_adapter.diff_refresh", gitBench.diffSamples);

  let finalRegressions: ReadonlyArray<RemoteStageBenchRegression> = [];
  if (baselineLatency) {
    const compared = compareBenchBaseline(report.latency, baselineLatency, config.thresholds);
    finalRegressions = compared.regressions;
    for (const added of compared.newScenarios) {
      logs.push({ level: "info", message: `INFO  baseline: new scenario '${added}' (skipped)` });
    }
    for (const missing of compared.missingScenarios) {
      logs.push({
        level: "info",
        message: `WARN  baseline: scenario '${missing}' absent from current run`,
      });
    }
    for (const reg of compared.regressions) {
      const deltaLabel =
        reg.deltaPct !== undefined ? `+${reg.deltaPct}% > ${reg.limit}%` : `limit +${reg.limit}`;
      logs.push({
        level: "error",
        message: `REGR  ${reg.scenario} ${reg.metric}: baseline=${reg.baseline} current=${reg.current} (${deltaLabel})`,
      });
    }
    if (compared.regressions.length === 0) {
      logs.push({ level: "info", message: "PASS  baseline: no regressions detected" });
    }
  }
  const finalReport: RemoteStageBenchReport = {
    ...report,
    regressions: finalRegressions,
  };

  for (const entry of logs) {
    if (entry.level === "error") {
      yield* Console.error(entry.message);
    } else {
      yield* Console.log(entry.message);
    }
  }

  if (config.outJson) {
    yield* fs.makeDirectory(path.dirname(config.outJson), { recursive: true }).pipe(
      Effect.andThen(
        fs.writeFileString(config.outJson, JSON.stringify(finalReport, null, 2) + "\n"),
      ),
      Effect.mapError(
        (cause) =>
          new RemoteStageBenchError({
            reason: `Failed to write report ${config.outJson}: ${String(cause)}`,
          }),
      ),
    );
  }

  if (finalReport.failures.length > 0 || finalReport.regressions.length > 0) {
    return yield* new RemoteStageBenchError({
      reason: `Remote stage benchmark finished with ${finalReport.failures.length} failure(s) and ${finalReport.regressions.length} regression(s).`,
    });
  }
  return finalReport;
});

const resolveRequiredOption = (
  cliValue: Option.Option<string>,
  envName: string,
  flagName: string,
) => {
  const fromCli = Option.getOrUndefined(cliValue);
  if (fromCli && fromCli.trim().length > 0) return Effect.succeed(fromCli.trim());
  return Config.NonEmptyString(envName).pipe(
    Effect.mapError(
      () =>
        new RemoteStageBenchError({
          reason: `Missing required --${flagName} flag (or ${envName} env var).`,
        }),
    ),
  );
};

export const remoteStageBenchCommand = Command.make(
  "remote-stage-bench",
  {
    endpoint: Flag.String("endpoint").pipe(
      Flag.withDescription("zxcz-v1 MCP HTTP endpoint (env: ZXCZ_STAGE_ENDPOINT)."),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("Remote project selector (env: ZXCZ_STAGE_REMOTE_PROJECT)."),
      Flag.optional,
    ),
    tokenFile: Flag.String("token-file").pipe(
      Flag.withDescription("Path to scoped PAT file (env: ZXCZ_STAGE_TOKEN_FILE)."),
      Flag.optional,
    ),
    mode: Flag.Literals("mode", MODE_LITERALS).pipe(
      Flag.withDescription("Run full verification + latency bench or latency bench only."),
      Flag.withDefault("full" as const),
    ),
    samples: Flag.String("samples").pipe(
      Flag.withSchema(SamplesSchema),
      Flag.withDescription("Samples per latency operation (minimum 3)."),
      Flag.withDefault(10),
    ),
    probeFile: Flag.String("probe-file").pipe(
      Flag.withDescription("Relative workspace file path for read_files and read_git_blob probes."),
      Flag.withDefault("README.md"),
    ),
    searchPattern: Flag.String("search-pattern").pipe(
      Flag.withDescription("Search pattern used by search_project_texts checks and benchmarks."),
      Flag.withDefault("def "),
    ),
    ordinaryCommit: Flag.String("ordinary-commit").pipe(
      Flag.withDescription("Optional ordinary commit SHA to verify with review_changes."),
      Flag.optional,
    ),
    mergeCommit: Flag.String("merge-commit").pipe(
      Flag.withDescription("Optional merge commit SHA to verify parent_policy handling."),
      Flag.optional,
    ),
    mergeParent: Flag.String("merge-parent").pipe(
      Flag.withDescription("Optional second parent SHA for merge exact policy verification."),
      Flag.optional,
    ),
    outJson: Flag.String("out-json").pipe(
      Flag.withDescription("Optional path to write the JSON benchmark report."),
      Flag.optional,
    ),
    baseline: Flag.String("baseline").pipe(
      Flag.withDescription(
        "Optional baseline JSON report path to compare against for regressions.",
      ),
      Flag.optional,
    ),
    maxP95RegressionPct: Flag.String("max-p95-regression-pct").pipe(
      Flag.withSchema(NonNegativeNumberSchema),
      Flag.withDescription("Max allowed P95 latency regression percent vs baseline (default 25)."),
      Flag.withDefault(DEFAULT_BENCH_THRESHOLDS.maxP95RegressionPct),
    ),
    maxBytesRegressionPct: Flag.String("max-bytes-regression-pct").pipe(
      Flag.withSchema(NonNegativeNumberSchema),
      Flag.withDescription(
        "Max allowed avg wire-bytes regression percent vs baseline (default 25).",
      ),
      Flag.withDefault(DEFAULT_BENCH_THRESHOLDS.maxBytesRegressionPct),
    ),
    maxRpcIncrease: Flag.String("max-rpc-increase").pipe(
      Flag.withSchema(NonNegativeIntSchema),
      Flag.withDescription("Max allowed RPC count increase per scenario vs baseline (default 0)."),
      Flag.withDefault(DEFAULT_BENCH_THRESHOLDS.maxRpcIncrease),
    ),
    allowNonStage: Flag.Boolean("allow-non-stage").pipe(
      Flag.withDescription(
        "Allow running mutating benchmark probes against a project selector without 'stage' or 'smoke'.",
      ),
      Flag.withDefault(false),
    ),
  },
  (args) =>
    Effect.gen(function* () {
      const endpointFromCli = Option.getOrUndefined(args.endpoint);
      const endpoint =
        endpointFromCli && endpointFromCli.trim().length > 0
          ? endpointFromCli.trim()
          : yield* Config.String("ZXCZ_STAGE_ENDPOINT").pipe(
              Config.withDefault(DEFAULT_ENDPOINT),
              Effect.mapError(
                () => new RemoteStageBenchError({ reason: "Invalid ZXCZ_STAGE_ENDPOINT." }),
              ),
            );
      const project = yield* resolveRequiredOption(
        args.project,
        "ZXCZ_STAGE_REMOTE_PROJECT",
        "project",
      );
      const tokenFile = yield* resolveRequiredOption(
        args.tokenFile,
        "ZXCZ_STAGE_TOKEN_FILE",
        "token-file",
      );
      yield* runRemoteStageBench({
        endpoint,
        project,
        tokenFile,
        mode: args.mode,
        samples: args.samples,
        probeFile: args.probeFile,
        searchPattern: args.searchPattern,
        ordinaryCommit: Option.getOrUndefined(args.ordinaryCommit),
        mergeCommit: Option.getOrUndefined(args.mergeCommit),
        mergeParent: Option.getOrUndefined(args.mergeParent),
        baselinePath: Option.getOrUndefined(args.baseline),
        thresholds: {
          maxP95RegressionPct: args.maxP95RegressionPct,
          maxBytesRegressionPct: args.maxBytesRegressionPct,
          maxRpcIncrease: args.maxRpcIncrease,
        },
        outJson: Option.getOrUndefined(args.outJson),
        allowNonStage: args.allowNonStage,
      });
    }),
).pipe(
  Command.withDescription(
    "Verify zxcz-v1 MCP contract invariants and measure cross-WAN P50/P95 latency.",
  ),
);

if (import.meta.main) {
  Command.run(remoteStageBenchCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
