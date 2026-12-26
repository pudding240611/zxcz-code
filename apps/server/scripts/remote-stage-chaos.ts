#!/usr/bin/env node
// @effect-diagnostics globalFetch:off globalJsonInEffect:off - Staging chaos drill exercises real MCP HTTP recovery flows.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import {
  normalizedBinding,
  RemoteRoutes,
  type RemoteBinding,
} from "../src/workspace/RemoteBinding.ts";
import {
  connectWorkspace,
  createMcpHttpClient,
  extractZxczStructuredContent,
  parseZxczV1InitCapabilities,
} from "../src/workspace/RemotePolicy.ts";

const DEFAULT_ENDPOINT = "http://127.0.0.1:18481/mcp";
const PROTECTED_PROD_PORTS = new Set([18480, 3773]);
const FAULT_MODES = ["simulated", "manual"] as const;
const ManualWaitSecsSchema = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(5),
);

export class RemoteStageChaosError extends Schema.TaggedError<RemoteStageChaosError>()(
  "RemoteStageChaosError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface RemoteStageChaosFaults {
  readonly disconnect?: Effect.Effect<void, RemoteStageChaosError> | undefined;
  readonly restartRunner?: Effect.Effect<void, RemoteStageChaosError> | undefined;
}

export interface RemoteStageChaosConfig {
  readonly endpoint: string;
  readonly project: string;
  readonly tokenFile: string;
  readonly faultMode: (typeof FAULT_MODES)[number];
  readonly manualWaitSecs?: number | undefined;
  readonly outJson?: string | undefined;
  readonly allowNonStage?: boolean | undefined;
  readonly transport?: typeof fetch | undefined;
  readonly faults?: RemoteStageChaosFaults | undefined;
}

export interface RemoteStageChaosScenarioResult {
  readonly name: string;
  readonly ok: boolean;
  readonly mode: "simulated" | "live";
  readonly durationMs: number;
  readonly detail: string;
  readonly error?: string | undefined;
}

export interface RemoteStageChaosReport {
  readonly endpoint: string;
  readonly project: string;
  readonly faultMode: (typeof FAULT_MODES)[number];
  readonly scenarios: ReadonlyArray<RemoteStageChaosScenarioResult>;
  readonly passed: number;
  readonly failed: number;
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

function deriveWriteBinding(endpoint: string, remoteProject: string): RemoteBinding | undefined {
  const parts = remoteProject.split(":");
  const runnerId = parts[0] === "agent" && parts.length === 3 ? parts[1]! : "";
  return normalizedBinding({
    workspaceKind: "remote",
    backend: "mcp",
    mcpEndpoint: endpoint,
    remoteProject,
    runnerId,
    access: "write",
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const isChaosError = Schema.is(RemoteStageChaosError);

function describeFailure(err: unknown): string {
  if (isChaosError(err)) return err.reason;
  const cause =
    err && typeof err === "object" && "cause" in err
      ? (err as { readonly cause?: unknown }).cause
      : undefined;
  const inner = cause !== undefined ? cause : err;
  return inner instanceof Error ? inner.message : String(inner);
}

const failChaos = (reason: string) => Effect.fail(new RemoteStageChaosError({ reason }));

const tryChaosPromise = <A>(fn: () => Promise<A>) =>
  Effect.tryPromise({
    try: fn,
    catch: (cause) => new RemoteStageChaosError({ reason: describeFailure(cause) }),
  });

const tryChaosSync = <A>(fn: () => A) =>
  Effect.try({
    try: fn,
    catch: (cause) => new RemoteStageChaosError({ reason: describeFailure(cause) }),
  });

function parseBodyMethod(init?: RequestInit): { method?: string; toolName?: string } {
  if (typeof init?.body !== "string") return {};
  try {
    const parsed = asRecord(JSON.parse(init.body));
    const params = asRecord(parsed?.params);
    return {
      ...(typeof parsed?.method === "string" ? { method: parsed.method } : {}),
      ...(typeof params?.name === "string" ? { toolName: params.name } : {}),
    };
  } catch {
    return {};
  }
}

function extractJobIdsFromUnknown(value: unknown): ReadonlyArray<string> {
  const found = new Set<string>();
  const scan = (node: unknown) => {
    if (typeof node === "string") {
      for (const match of node.matchAll(/\bwc_job_[A-Za-z0-9_-]+\b/g)) {
        found.add(match[0]);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) scan(item);
      return;
    }
    const rec = asRecord(node);
    if (rec) {
      for (const v of Object.values(rec)) scan(v);
    }
  };
  scan(value);
  return [...found];
}

function makeControlSession(binding: RemoteBinding, token: string, transport: typeof fetch) {
  let client: ReturnType<typeof createMcpHttpClient> | undefined;

  const ensureClient = async (signal: AbortSignal) => {
    if (client) return client;
    const next = createMcpHttpClient({
      mcpEndpoint: binding.mcpEndpoint,
      token,
      transport,
    });
    const initRes = await next(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "remote-stage-chaos", version: "1" },
      },
      false,
      signal,
    );
    if (!parseZxczV1InitCapabilities(initRes)) {
      throw new Error("Remote runner does not support zxcz-v1.");
    }
    await next("notifications/initialized", {}, true, signal);
    client = next;
    return next;
  };

  const call = async (
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> => {
    const signal = AbortSignal.timeout(timeoutMs);
    const attempt = async (): Promise<Record<string, unknown>> => {
      const c = await ensureClient(signal);
      const res = await c(
        "tools/call",
        { name: toolName, arguments: { project: binding.remoteProject, ...args } },
        false,
        signal,
      );
      const sc = extractZxczStructuredContent(res);
      if (!sc || !sc.success) {
        throw new Error(`Control tool ${toolName} failed.`);
      }
      return sc.output;
    };
    try {
      return await attempt();
    } catch {
      client = undefined;
      return await attempt();
    }
  };

  const listActiveJobIds = async (): Promise<ReadonlyArray<string>> => {
    const out = await call("list_jobs", { status: "active", limit: 100 });
    const jobs = Array.isArray(out.jobs) ? out.jobs : [];
    return jobs
      .map((entry) => asRecord(entry)?.job_id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
  };

  const reset = () => {
    client = undefined;
  };

  return { call, listActiveJobIds, reset };
}

async function probeInitialize(
  binding: RemoteBinding,
  token: string,
  transport: typeof fetch,
  timeoutMs = 5_000,
): Promise<{ readonly ok: boolean; readonly admissionSeq?: number }> {
  try {
    const client = createMcpHttpClient({
      mcpEndpoint: binding.mcpEndpoint,
      token,
      transport,
    });
    const initRes = await client(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "remote-stage-chaos", version: "1" },
      },
      false,
      AbortSignal.timeout(timeoutMs),
    );
    const caps = parseZxczV1InitCapabilities(initRes);
    return caps ? { ok: true, admissionSeq: caps.currentAdmissionSeq } : { ok: false };
  } catch {
    return { ok: false };
  }
}

const waitForManualFaultAndRecovery = Effect.fnUntraced(function* (
  binding: RemoteBinding,
  token: string,
  transport: typeof fetch,
  deadlineMs: number,
) {
  let sawFailure = false;
  while (performance.now() < deadlineMs) {
    const probe = yield* tryChaosPromise(() => probeInitialize(binding, token, transport, 2_000));
    if (!sawFailure && !probe.ok) {
      sawFailure = true;
    } else if (sawFailure && probe.ok) {
      return;
    }
    yield* Effect.sleep("1 second");
  }
  return yield* failChaos(
    sawFailure
      ? "Timed out waiting for runner initialize recovery."
      : "Timed out waiting to observe runner disconnect/restart failure.",
  );
});

export function formatChaosSummaryTable(report: RemoteStageChaosReport): string {
  const lines = [
    `Remote Stage Chaos Summary (${report.passed}/${report.scenarios.length} PASS, faultMode=${report.faultMode})`,
    "STATUS  MODE       DURATION  SCENARIO                                 DETAIL",
  ];
  for (const s of report.scenarios) {
    const status = s.ok ? "PASS  " : "FAIL  ";
    const mode = s.mode.padEnd(9);
    const ms = `${s.durationMs}ms`.padStart(8);
    const name = s.name.padEnd(40);
    const info = s.ok ? s.detail : (s.error ?? s.detail);
    lines.push(`${status}  ${mode}  ${ms}  ${name} ${info}`);
  }
  return lines.join("\n");
}

export const runRemoteStageChaos = Effect.fn("RemoteStageChaos.run")(function* (
  config: RemoteStageChaosConfig,
) {
  const port = parseEndpointPort(config.endpoint);
  if (port !== undefined && PROTECTED_PROD_PORTS.has(port)) {
    return yield* failChaos(
      `Unconditionally refusing chaos drill against protected production port ${port}.`,
    );
  }
  const binding = deriveWriteBinding(config.endpoint, config.project);
  if (!binding) {
    return yield* failChaos(
      `Endpoint '${config.endpoint}' and project '${config.project}' must form a valid loopback zxcz-v1 remote binding.`,
    );
  }
  if (!config.allowNonStage && !/(?:stage|smoke)/i.test(config.project)) {
    return yield* failChaos(
      `Refusing to run chaos drill against non-stage project '${config.project}' without --allow-non-stage.`,
    );
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const token = (yield* fs.readFileString(config.tokenFile).pipe(
    Effect.mapError(
      (cause) =>
        new RemoteStageChaosError({
          reason: `Failed to read token file ${config.tokenFile}: ${String(cause)}`,
        }),
    ),
  )).trim();
  if (token.length === 0) {
    return yield* failChaos(`Token file ${config.tokenFile} is empty.`);
  }

  const baseTransport = config.transport ?? fetch;
  const manualWaitMs = (config.manualWaitSecs ?? 60) * 1_000;
  const createdJobIds = new Set<string>();
  const control = makeControlSession(binding, token, baseTransport);

  const preflightJobs = yield* tryChaosPromise(() => control.listActiveJobIds()).pipe(
    Effect.mapError(
      (err) =>
        new RemoteStageChaosError({
          reason: `Chaos preflight failed while listing active jobs: ${err.reason}`,
        }),
    ),
  );
  if (preflightJobs.length > 0) {
    return yield* failChaos(
      `Refusing to start chaos drill while ${preflightJobs.length} active job(s) already exist on ${config.project}.`,
    );
  }

  const scenarios: RemoteStageChaosScenarioResult[] = [];
  const runScenario = Effect.fnUntraced(function* (
    name: string,
    mode: "simulated" | "live",
    fn: () => Effect.Effect<string, RemoteStageChaosError>,
  ) {
    const t0 = performance.now();
    const outcome = yield* Effect.result(fn());
    const durationMs = Math.round(performance.now() - t0);
    if (outcome._tag === "Success") {
      scenarios.push({ name, ok: true, mode, durationMs, detail: outcome.success });
    } else {
      scenarios.push({
        name,
        ok: false,
        mode,
        durationMs,
        detail: "",
        error: describeFailure(outcome.failure),
      });
    }
  });

  const assertNoCreatedOrphans = Effect.fnUntraced(function* () {
    if (createdJobIds.size === 0) return;
    const active = new Set(yield* tryChaosPromise(() => control.listActiveJobIds()));
    const orphans = [...createdJobIds].filter((id) => active.has(id));
    if (orphans.length > 0) {
      return yield* failChaos(`Orphan drill job(s) still active: ${orphans.join(", ")}`);
    }
  });

  yield* Effect.gen(function* () {
    // 1. Mid-command disconnect & reconnect + deterministic in-flight fencing.
    const disconnectMode: "simulated" | "live" =
      config.faults?.disconnect !== undefined || config.faultMode === "manual"
        ? "live"
        : "simulated";
    yield* runScenario("chaos1.ws_disconnect_reconnect", disconnectMode, () =>
      Effect.gen(function* () {
        let dropNextExecute = disconnectMode === "simulated";
        let capturedRequestId: string | undefined;
        let capturedSentAfterSeq = 0;
        const faultTransport: typeof fetch = async (url, init) => {
          const info = parseBodyMethod(init);
          if (info.method === "tools/call" && info.toolName === "run_shell") {
            try {
              const args = asRecord(asRecord(JSON.parse(String(init?.body)))?.params)?.arguments;
              const rec = asRecord(args);
              if (typeof rec?.client_request_id === "string") {
                capturedRequestId = rec.client_request_id;
              }
              if (typeof rec?.sent_after_seq === "number") {
                capturedSentAfterSeq = rec.sent_after_seq;
              }
            } catch {}
            if (dropNextExecute) {
              dropNextExecute = false;
              throw new TypeError("Simulated mid-command transport disconnect");
            }
          }
          return baseTransport(url, init);
        };

        if (config.faultMode === "manual" && !config.faults?.disconnect) {
          yield* Console.log(
            `[manual] chaos1: disconnect and reconnect the staging runner within ${Math.round(manualWaitMs / 1000)}s...`,
          );
          yield* waitForManualFaultAndRecovery(
            binding,
            token,
            baseTransport,
            performance.now() + manualWaitMs,
          );
        }

        const proxy = yield* tryChaosPromise(() =>
          connectWorkspace(binding, token, faultTransport, { stopTimeoutMs: 1_500 }),
        );
        yield* Effect.gen(function* () {
          if (config.faults?.disconnect) {
            yield* config.faults.disconnect;
          }
          if (disconnectMode === "simulated") {
            const dropOutcome = yield* Effect.result(
              tryChaosPromise(() =>
                proxy.handle({
                  method: "tools/call",
                  params: { name: "run_shell", arguments: { command: "echo disconnect-probe" } },
                }),
              ),
            );
            if (dropOutcome._tag === "Success") {
              return yield* failChaos("Expected simulated mid-command drop to fail.");
            }
            if (!capturedRequestId) {
              return yield* failChaos("Failed to capture hub client_request_id for fencing.");
            }
            const fenceOut = yield* tryChaosPromise(() =>
              control.call("fence_execution_requests", {
                items: [
                  {
                    client_request_id: capturedRequestId,
                    sent_after_seq: capturedSentAfterSeq,
                  },
                ],
              }),
            );
            const items = Array.isArray(fenceOut.items) ? fenceOut.items : [];
            const verdict = asRecord(items[0])?.status;
            if (typeof verdict !== "string") {
              return yield* failChaos(
                "Missing fence_execution_requests verdict for dropped command.",
              );
            }
            const stopJobs = proxy.stopJobs;
            if (!stopJobs) {
              return yield* failChaos("Remote proxy does not expose stopJobs.");
            }
            const stopRes = yield* tryChaosPromise(() => stopJobs());
            if (!stopRes.confirmed) {
              return yield* failChaos("Failed to confirm stop/reconcile after disconnect.");
            }
          }
        }).pipe(Effect.ensuring(Effect.sync(() => proxy.close())));

        const recovered = yield* tryChaosPromise(() =>
          connectWorkspace(binding, token, baseTransport),
        );
        yield* Effect.gen(function* () {
          const okRes = yield* tryChaosPromise(() =>
            recovered.handle({
              method: "tools/call",
              params: { name: "run_shell", arguments: { command: "echo chaos1-ok" } },
            }),
          );
          if (asRecord(okRes)?.isError === true) {
            return yield* failChaos("Post-reconnect run_shell returned error.");
          }
        }).pipe(Effect.ensuring(Effect.sync(() => recovered.close())));

        yield* assertNoCreatedOrphans();
        return disconnectMode === "simulated"
          ? "simulated mid-command drop fenced + stop confirmed, post-reconnect echo ok, 0 orphans"
          : "live disconnect recovered, post-reconnect echo ok, 0 orphans";
      }),
    );

    // 2. Active job stop: confirmed path AND unconfirmed-stop banner -> reconcile recovery path.
    yield* runScenario("chaos2.stop_confirmed_vs_unconfirmed", "simulated", () =>
      Effect.gen(function* () {
        const routes = new RemoteRoutes();
        const threadConfirmed = ThreadId.make("chaos-stop-confirmed");
        const threadUnconfirmed = ThreadId.make("chaos-stop-unconfirmed");
        const threadBlocked = ThreadId.make("chaos-stop-blocked");

        // Path A: confirmed stop.
        const proxyA = yield* tryChaosPromise(() =>
          connectWorkspace(binding, token, baseTransport, { stopTimeoutMs: 5_000 }),
        );
        let releaseA: (() => void) | undefined;
        yield* Effect.gen(function* () {
          releaseA = yield* tryChaosSync(() => routes.bind(threadConfirmed, binding, proxyA));
          const bgA = yield* tryChaosPromise(() =>
            proxyA.handle({
              method: "tools/call",
              params: {
                name: "run_shell",
                arguments: { command: "sleep 30", sync_wait_secs: 1, timeout_secs: 60 },
              },
            }),
          );
          for (const id of extractJobIdsFromUnknown(bgA)) createdJobIds.add(id);
          const stopA = yield* tryChaosPromise(() => routes.prepareStop(threadConfirmed));
          if (!stopA.confirmed) {
            return yield* failChaos(
              `Expected confirmed stop on Path A, got: ${stopA.detail ?? "unconfirmed"}`,
            );
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              releaseA?.();
              proxyA.close();
            }),
          ),
        );
        if (routes.hasUnconfirmedStop(threadConfirmed)) {
          return yield* failChaos("Confirmed stop must not leave hasUnconfirmedStop=true.");
        }

        // Path B: unconfirmed stop banner path -> pending lock holds writer -> reconcile recovers.
        let failStopControl = false;
        const stopFaultTransport: typeof fetch = async (url, init) => {
          const info = parseBodyMethod(init);
          if (
            failStopControl &&
            info.method === "tools/call" &&
            (info.toolName === "stop_job" || info.toolName === "list_jobs")
          ) {
            return new Response("simulated control outage", { status: 503 });
          }
          return baseTransport(url, init);
        };
        const proxyB = yield* tryChaosPromise(() =>
          connectWorkspace(binding, token, stopFaultTransport, {
            stopTimeoutMs: 1_200,
            requestTimeoutMs: 1_200,
          }),
        );
        let releaseB: (() => void) | undefined;
        let releasedB = false;
        const ensureReleaseB = () => {
          if (!releasedB && releaseB) {
            releasedB = true;
            releaseB();
          }
        };
        yield* Effect.gen(function* () {
          releaseB = yield* tryChaosSync(() => routes.bind(threadUnconfirmed, binding, proxyB));
          const bgB = yield* tryChaosPromise(() =>
            proxyB.handle({
              method: "tools/call",
              params: {
                name: "run_shell",
                arguments: { command: "sleep 30", sync_wait_secs: 1, timeout_secs: 60 },
              },
            }),
          );
          for (const id of extractJobIdsFromUnknown(bgB)) createdJobIds.add(id);
          failStopControl = true;
          const stopB = yield* tryChaosPromise(() => routes.prepareStop(threadUnconfirmed));
          if (stopB.confirmed) {
            return yield* failChaos("Expected Path B stop to be unconfirmed under control outage.");
          }
          ensureReleaseB();
          if (!routes.hasUnconfirmedStop(threadUnconfirmed)) {
            return yield* failChaos(
              "Expected hasUnconfirmedStop=true after releasing unconfirmed route.",
            );
          }
          if (routes.getWriterLockHolder(threadUnconfirmed) !== threadUnconfirmed) {
            return yield* failChaos("Expected pending unconfirmed thread to retain writer lock.");
          }
          const proxyC = yield* tryChaosPromise(() =>
            connectWorkspace(binding, token, baseTransport),
          );
          yield* Effect.gen(function* () {
            const blockedOutcome = yield* Effect.result(
              tryChaosSync(() => routes.bind(threadBlocked, binding, proxyC)),
            );
            const blockedMessage =
              blockedOutcome._tag === "Failure" ? describeFailure(blockedOutcome.failure) : "";
            if (!/unsettled|busy/i.test(blockedMessage)) {
              return yield* failChaos(
                `Expected blocked writer bind error, got: '${blockedMessage}'`,
              );
            }
            failStopControl = false;
            const reconciled = yield* tryChaosPromise(() =>
              routes.reconcileThread(threadUnconfirmed),
            );
            if (!reconciled.confirmed) {
              return yield* failChaos(`Reconcile failed: ${reconciled.detail ?? "unconfirmed"}`);
            }
            if (routes.getWriterLockHolder(threadUnconfirmed) !== null) {
              return yield* failChaos("Writer lock not cleared after reconcile.");
            }
            const releaseC = yield* tryChaosSync(() => routes.bind(threadBlocked, binding, proxyC));
            releaseC();
          }).pipe(Effect.ensuring(Effect.sync(() => proxyC.close())));
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              failStopControl = false;
              ensureReleaseB();
              if (!releaseB) proxyB.close();
            }),
          ),
        );
        yield* assertNoCreatedOrphans();
        return "Path A confirmed; Path B unconfirmed banner -> lock held -> reconcile recovered";
      }),
    );

    // 3. Concurrent write-lease contention ("Remote workspace busy") + clean release.
    yield* runScenario("chaos3.write_lease_contention_and_release", "simulated", () =>
      Effect.gen(function* () {
        const routes = new RemoteRoutes();
        const threadA = ThreadId.make("chaos-lease-a");
        const threadB = ThreadId.make("chaos-lease-b");
        const proxyA = yield* tryChaosPromise(() =>
          connectWorkspace(binding, token, baseTransport),
        );
        const proxyB = yield* tryChaosPromise(() =>
          connectWorkspace(binding, token, baseTransport),
        ).pipe(Effect.tapError(() => Effect.sync(() => proxyA.close())));
        let releaseA: (() => void) | undefined;
        let releaseB: (() => void) | undefined;
        yield* Effect.gen(function* () {
          releaseA = yield* tryChaosSync(() => routes.bind(threadA, binding, proxyA));
          const busyOutcome = yield* Effect.result(
            tryChaosSync(() => routes.bind(threadB, binding, proxyB)),
          );
          const busyErr =
            busyOutcome._tag === "Failure" ? describeFailure(busyOutcome.failure) : "";
          if (!busyErr.includes("Remote workspace busy")) {
            return yield* failChaos(`Expected 'Remote workspace busy', got: '${busyErr}'`);
          }
          if (routes.getWriterLockHolder(threadA) !== threadA) {
            return yield* failChaos("Writer lock holder mismatch during contention.");
          }
          yield* tryChaosPromise(() => routes.prepareStop(threadA));
          releaseA();
          releaseA = undefined;
          if (routes.getWriterLockHolder(threadA) !== null) {
            return yield* failChaos("Writer lock remained stuck after owner release.");
          }
          releaseB = yield* tryChaosSync(() => routes.bind(threadB, binding, proxyB));
          const okRes = yield* tryChaosPromise(() =>
            proxyB.handle({
              method: "tools/call",
              params: { name: "run_shell", arguments: { command: "echo chaos3-ok" } },
            }),
          );
          if (asRecord(okRes)?.isError === true) {
            return yield* failChaos("Post-release writer command failed.");
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              releaseA?.();
              releaseB?.();
              proxyA.close();
              proxyB.close();
            }),
          ),
        );
        yield* assertNoCreatedOrphans();
        return "hub-local lease rejected concurrent writer (Remote workspace busy); post-release echo ok";
      }),
    );

    // 4. Runner restart while hub stays up -> online recovery & next turn execution.
    const restartMode: "simulated" | "live" =
      config.faults?.restartRunner !== undefined || config.faultMode === "manual"
        ? "live"
        : "simulated";
    yield* runScenario("chaos4.runner_restart_while_hub_stays_up", restartMode, () =>
      Effect.gen(function* () {
        if (config.faults?.restartRunner) {
          yield* config.faults.restartRunner;
        } else if (config.faultMode === "manual") {
          yield* Console.log(
            `[manual] chaos4: restart the staging runner (keeping hub up) within ${Math.round(manualWaitMs / 1000)}s...`,
          );
          yield* waitForManualFaultAndRecovery(
            binding,
            token,
            baseTransport,
            performance.now() + manualWaitMs,
          );
        } else {
          let expireOnce = true;
          const restartTransport: typeof fetch = async (url, init) => {
            const info = parseBodyMethod(init);
            if (expireOnce && info.method === "tools/call" && info.toolName === "run_shell") {
              expireOnce = false;
              return new Response("session expired after restart", { status: 404 });
            }
            return baseTransport(url, init);
          };
          const staleProxy = yield* tryChaosPromise(() =>
            connectWorkspace(binding, token, restartTransport),
          );
          yield* Effect.gen(function* () {
            const expiredOutcome = yield* Effect.result(
              tryChaosPromise(() =>
                staleProxy.handle({
                  method: "tools/call",
                  params: { name: "run_shell", arguments: { command: "echo pre-restart" } },
                }),
              ),
            );
            if (expiredOutcome._tag === "Success") {
              return yield* failChaos("Expected stale session call to fail with 404.");
            }
          }).pipe(Effect.ensuring(Effect.sync(() => staleProxy.close())));
        }

        control.reset();
        const probe = yield* tryChaosPromise(() =>
          probeInitialize(binding, token, baseTransport, 10_000),
        );
        if (!probe.ok) {
          return yield* failChaos("Runner initialize readiness probe failed after restart.");
        }
        const freshProxy = yield* tryChaosPromise(() =>
          connectWorkspace(binding, token, baseTransport),
        );
        yield* Effect.gen(function* () {
          const shellRes = yield* tryChaosPromise(() =>
            freshProxy.handle({
              method: "tools/call",
              params: { name: "run_shell", arguments: { command: "echo chaos4-ok" } },
            }),
          );
          if (asRecord(shellRes)?.isError === true) {
            return yield* failChaos("Post-restart run_shell failed.");
          }
          const gitRes = yield* tryChaosPromise(() =>
            freshProxy.handle({
              method: "tools/call",
              params: { name: "get_git_status", arguments: {} },
            }),
          );
          if (asRecord(gitRes)?.isError === true) {
            return yield* failChaos("Post-restart get_git_status failed.");
          }
        }).pipe(Effect.ensuring(Effect.sync(() => freshProxy.close())));
        yield* assertNoCreatedOrphans();
        return `initialize ready (seq=${probe.admissionSeq ?? 0}), next turn run_shell + get_git_status ok`;
      }),
    );
  }).pipe(
    Effect.ensuring(
      Effect.promise(async () => {
        for (const jobId of createdJobIds) {
          await control.call("stop_job", { job_id: jobId, confirm: true }).catch(() => undefined);
        }
      }),
    ),
  );

  const passed = scenarios.filter((s) => s.ok).length;
  const failed = scenarios.length - passed;
  const report: RemoteStageChaosReport = {
    endpoint: config.endpoint,
    project: config.project,
    faultMode: config.faultMode,
    scenarios,
    passed,
    failed,
  };

  yield* Console.log(formatChaosSummaryTable(report));

  if (config.outJson) {
    yield* fs.makeDirectory(path.dirname(config.outJson), { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(config.outJson, JSON.stringify(report, null, 2) + "\n")),
      Effect.mapError(
        (cause) =>
          new RemoteStageChaosError({
            reason: `Failed to write chaos report ${config.outJson}: ${String(cause)}`,
          }),
      ),
    );
  }

  if (failed > 0) {
    const failedSummary = scenarios
      .filter((s) => !s.ok)
      .map((s) => `${s.name}: ${s.error ?? "failed"}`)
      .join("; ");
    return yield* failChaos(
      `Remote stage chaos drill finished with ${failed} failing scenario(s): ${failedSummary}`,
    );
  }
  return report;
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
        new RemoteStageChaosError({
          reason: `Missing required --${flagName} flag (or ${envName} env var).`,
        }),
    ),
  );
};

export const remoteStageChaosCommand = Command.make(
  "remote-stage-chaos",
  {
    endpoint: Flag.String("endpoint").pipe(
      Flag.withDescription("Loopback zxcz-v1 MCP staging endpoint (env: ZXCZ_STAGE_ENDPOINT)."),
      Flag.optional,
    ),
    project: Flag.String("project").pipe(
      Flag.withDescription("Staging remote project selector (env: ZXCZ_STAGE_REMOTE_PROJECT)."),
      Flag.optional,
    ),
    tokenFile: Flag.String("token-file").pipe(
      Flag.withDescription("Path to scoped PAT file (env: ZXCZ_STAGE_TOKEN_FILE)."),
      Flag.optional,
    ),
    faultMode: Flag.Literals("fault-mode", FAULT_MODES).pipe(
      Flag.withDescription(
        "Fault injection mode: 'simulated' (transport) or 'manual' (operator prompt).",
      ),
      Flag.withDefault("simulated" as const),
    ),
    manualWaitSecs: Flag.String("manual-wait-secs").pipe(
      Flag.withSchema(ManualWaitSecsSchema),
      Flag.withDescription("Timeout in seconds when waiting for manual fault & recovery (min 5)."),
      Flag.withDefault(60),
    ),
    outJson: Flag.String("out-json").pipe(
      Flag.withDescription("Optional path to write machine-readable chaos PASS/FAIL JSON."),
      Flag.optional,
    ),
    allowNonStage: Flag.Boolean("allow-non-stage").pipe(
      Flag.withDescription(
        "Allow project selectors without 'stage'/'smoke' (never bypasses protected port 18480/3773 guard).",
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
                () => new RemoteStageChaosError({ reason: "Invalid ZXCZ_STAGE_ENDPOINT." }),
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
      yield* runRemoteStageChaos({
        endpoint,
        project,
        tokenFile,
        faultMode: args.faultMode,
        manualWaitSecs: args.manualWaitSecs,
        outJson: Option.getOrUndefined(args.outJson),
        allowNonStage: args.allowNonStage,
      });
    }),
).pipe(
  Command.withDescription(
    "Run 4 non-destructive remote recovery chaos scenarios against an isolated staging runner.",
  ),
);

if (import.meta.main) {
  Command.run(remoteStageChaosCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
