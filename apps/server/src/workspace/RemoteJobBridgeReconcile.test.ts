import { expect, it, vi } from "vite-plus/test";
import type { RemoteBinding } from "./RemoteBinding.ts";
import { createRemoteJobTracker, markTransientControlTransportError } from "./RemoteJobBridge.ts";

const WRITE_BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:reconcile-repo",
  runnerId: "seattle",
  access: "write",
};
const READ_ONLY_BINDING: RemoteBinding = { ...WRITE_BINDING, access: "read-only" };
const FULL_TOOLS = new Set(["stop_job", "observe_jobs", "call_runtime_tool"]);
const IDLE_OK = { attempted: false, confirmed: true, stoppedJobIds: [] };
const settled = (...ids: Array<string>) => ({
  attempted: true,
  confirmed: true,
  stoppedJobIds: ids,
});

const textResult = (text: string): Record<string, unknown> => ({
  content: [{ type: "text", text }],
});
const jsonText = (value: unknown) => textResult(JSON.stringify(value));
const observePayload = (id: string, state: "queued" | "running" | "completed") =>
  state === "completed"
    ? `completed; exit_code: 0\njob_id: ${id}\ncommand_execution_state: completed\n`
    : `${state}\njob_id: ${id}\ncommand_execution_state: ${state}\n`;
const isObserveCall = (method: string, rec: Record<string, unknown>) =>
  method === "tools/call" && rec.name === "observe_jobs";
const isListJobsCall = (method: string, rec: Record<string, unknown>) =>
  method === "tools/call" &&
  rec.name === "call_runtime_tool" &&
  (rec.arguments as { tool?: string } | undefined)?.tool === "list_jobs";
const listJobsArgsOf = (rec: Record<string, unknown>) =>
  ((rec.arguments as { arguments?: Record<string, unknown> } | undefined)?.arguments ??
    {}) as Record<string, unknown>;

const makeTracker = (
  sendControl: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
  opts?: {
    binding?: RemoteBinding;
    rawToolNames?: ReadonlySet<string> | undefined;
    graceMs?: number;
  },
) =>
  createRemoteJobTracker({
    binding: opts?.binding ?? WRITE_BINDING,
    rawToolNames: opts?.rawToolNames ?? FULL_TOOLS,
    sendControl: (method, params) => sendControl(method, (params ?? {}) as Record<string, unknown>),
    redactIrreversible: (text) => text,
    stopTimeoutMs: 1_000,
    executeRecoveryGraceMs: opts?.graceMs,
    mutationRecoveryGraceMs: opts?.graceMs,
  });

const adoptOwned = (
  tracker: ReturnType<typeof makeTracker>,
  ids: ReadonlyArray<string>,
  uncertainExecute = false,
) => tracker.adoptPendingState({ activeJobIds: ids, ownedJobIds: ids, uncertainExecute });

it("reconcilePendingWork is observe-only, coalesces concurrent calls, and settles only on explicit terminal observe_jobs", async () => {
  const calls: Array<unknown> = [];
  let jobState: "queued" | "running" | "completed" = "queued";
  let gate: {
    entered: PromiseWithResolvers<void>;
    release: PromiseWithResolvers<void>;
  } | null = null;

  const tracker = makeTracker(async (method, rec) => {
    calls.push(rec.name ?? method);
    if (isObserveCall(method, rec)) {
      if (gate) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      return textResult(observePayload("wc_job_active_1", jobState));
    }
    throw new Error(`Unexpected call: ${method}`);
  });
  adoptOwned(tracker, ["wc_job_active_1"]);

  const queued = await tracker.reconcilePendingWork();
  expect(queued.confirmed).toBe(false);
  expect(queued.detail).toContain("wc_job_active_1");
  expect(tracker.hasPendingStopWork()).toBe(true);

  jobState = "running";
  gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  const callsBefore = calls.length;
  const p1 = tracker.reconcilePendingWork();
  const p2 = tracker.reconcilePendingWork();
  await gate.entered.promise;
  gate.release.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toEqual(r2);
  expect(r1.confirmed).toBe(false);
  expect(calls.length - callsBefore).toBe(1);
  gate = null;

  jobState = "completed";
  expect(await tracker.reconcilePendingWork()).toEqual(settled("wc_job_active_1"));
  expect(tracker.hasPendingStopWork()).toBe(false);
  expect(calls).not.toContain("stop_job");

  const callsAfterSettle = calls.length;
  expect(await tracker.reconcilePendingWork()).toEqual(IDLE_OK);
  expect(calls.length).toBe(callsAfterSettle);

  const roSend = vi.fn(async () => textResult("No jobs.\n"));
  const roTracker = makeTracker(roSend, { binding: READ_ONLY_BINDING });
  roTracker.adoptPendingState({ activeJobIds: ["wc_job_ro_1"], uncertainExecute: true });
  expect(await roTracker.reconcilePendingWork()).toEqual(IDLE_OK);
  expect(roSend).not.toHaveBeenCalled();
});

it("keeps persisted jobs unsettled when observe_jobs is missing, transient, or contradictory", async () => {
  const missingCalls: Array<unknown> = [];
  const missingTracker = makeTracker(
    async (method, rec) => {
      missingCalls.push(rec.name);
      if (method === "tools/call" && rec.name === "stop_job") throw new Error("stop_job failed");
      if (isListJobsCall(method, rec)) return textResult("No jobs.\n");
      throw new Error(`Unexpected call: ${method}`);
    },
    { rawToolNames: new Set(["stop_job", "call_runtime_tool"]) },
  );
  adoptOwned(missingTracker, ["wc_job_no_obs"]);
  const recMissing = await missingTracker.reconcilePendingWork();
  expect(recMissing.confirmed).toBe(false);
  expect(recMissing.detail).toContain("observe_jobs is unavailable");
  expect(missingCalls).not.toContain("stop_job");
  const stopMissing = await missingTracker.stopJobs();
  expect(stopMissing.confirmed).toBe(false);
  expect(stopMissing.detail).toContain("observe_jobs is unavailable");
  expect(missingTracker.hasPendingStopWork()).toBe(true);

  for (const mode of ["queued_visible", "filtered_response"] as const) {
    const seenListArgs: Array<Record<string, unknown>> = [];
    const queuedStop = makeTracker(async (method, rec) => {
      if (method === "tools/call" && rec.name === "stop_job") throw new Error("stop_job failed");
      if (isObserveCall(method, rec))
        throw markTransientControlTransportError(new Error("HTTP 503"));
      if (isListJobsCall(method, rec)) {
        const listArgs = listJobsArgsOf(rec);
        seenListArgs.push(listArgs);
        return mode === "filtered_response"
          ? jsonText({ status_filter: "running", jobs: [] })
          : textResult(
              listArgs.status === "running"
                ? "No jobs.\n"
                : "wc_job_queued_stop | queued | sleep 30\n",
            );
      }
      throw new Error(`Unexpected call: ${method}`);
    });
    adoptOwned(queuedStop, ["wc_job_queued_stop"]);
    expect((await queuedStop.stopJobs()).confirmed, mode).toBe(false);
    expect(queuedStop.hasPendingStopWork(), mode).toBe(true);
    expect(seenListArgs.length, mode).toBeGreaterThan(0);
    for (const args of seenListArgs) expect(args.status, mode).toBeUndefined();
  }

  let observeMode: "http_503" | "transient_envelope" | "malformed" | "terminal" = "http_503";
  const transientTracker = makeTracker(async (method, rec) => {
    if (isObserveCall(method, rec)) {
      if (observeMode === "http_503") throw markTransientControlTransportError(new Error("503"));
      if (observeMode === "transient_envelope")
        return jsonText({ ok: false, error: "wait timed out" });
      return observeMode === "malformed"
        ? textResult("completed; exit_code: 0\n")
        : textResult(observePayload("wc_job_trans_1", "completed"));
    }
    if (isListJobsCall(method, rec)) return textResult("No jobs.\n");
    throw new Error(`Unexpected call: ${method}`);
  });
  adoptOwned(transientTracker, ["wc_job_trans_1"]);
  for (const [mode, expectedContra] of [
    ["http_503", undefined],
    ["transient_envelope", undefined],
    ["malformed", ["wc_job_trans_1"]],
  ] as const) {
    observeMode = mode;
    expect((await transientTracker.reconcilePendingWork()).confirmed, mode).toBe(false);
    expect(transientTracker.exportPendingState().contradictedJobIds, mode).toEqual(expectedContra);
  }
  observeMode = "terminal";
  expect(await transientTracker.reconcilePendingWork()).toEqual(settled("wc_job_trans_1"));
  expect(transientTracker.hasPendingStopWork()).toBe(false);
});

it("keeps an interrupted execute with no job ID uncertain across delayed registration, pagination cursors, and filtered discovery", async () => {
  let virtualNow = 10_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);

  const preCrash = makeTracker(async () => textResult("No jobs.\n"));
  expect((await preCrash.acquireWriteSlot("execute", 1_000)).ok).toBe(true);
  const exported = preCrash.exportPendingState();
  expect(exported.activeJobIds).toEqual([]);
  expect(exported.uncertainExecute).toBe(true);
  expect(exported.uncertainExecuteDeadlineMs).toBeUndefined();
  const persistedAfterCrash = { activeJobIds: exported.activeJobIds, uncertainExecute: true };

  const listArgsSeen: Array<Record<string, unknown>> = [];
  let runnerPhase: "empty" | "queued" | "completed" = "empty";
  let probeHealthy = false;
  let advanceDuringListMs = 0;
  const postCrash = makeTracker(
    async (method, rec) => {
      if (method === "tools/list") return probeHealthy ? { tools: [] } : { is_error: true };
      if (isListJobsCall(method, rec)) {
        virtualNow += advanceDuringListMs;
        advanceDuringListMs = 0;
        const listArgs = listJobsArgsOf(rec);
        listArgsSeen.push(listArgs);
        return runnerPhase === "empty" || listArgs.status === "running"
          ? textResult("No jobs.\n")
          : textResult(`wc_job_crash_q1 | ${runnerPhase} | sleep 30\n`);
      }
      if (isObserveCall(method, rec)) {
        return textResult(
          observePayload("wc_job_crash_q1", runnerPhase === "completed" ? "completed" : "queued"),
        );
      }
      throw new Error(`Unexpected call: ${method}`);
    },
    { graceMs: 2_000 },
  );
  postCrash.adoptPendingState(persistedAfterCrash);

  expect((await postCrash.reconcilePendingWork()).confirmed).toBe(false);
  expect(listArgsSeen).toEqual([{ project: WRITE_BINDING.remoteProject }]);

  virtualNow = 10_500;
  runnerPhase = "queued";
  const discovered = await postCrash.reconcilePendingWork();
  expect(discovered.confirmed).toBe(false);
  expect(discovered.detail).toContain("wc_job_crash_q1");
  expect(postCrash.exportPendingState().activeJobIds).toContain("wc_job_crash_q1");

  virtualNow = 11_000;
  runnerPhase = "completed";
  const terminalDuringGrace = await postCrash.reconcilePendingWork();
  expect(terminalDuringGrace.confirmed).toBe(false);
  expect(terminalDuringGrace.stoppedJobIds).toEqual(["wc_job_crash_q1"]);

  probeHealthy = true;
  virtualNow = 11_950;
  advanceDuringListMs = 100;
  expect((await postCrash.reconcilePendingWork()).confirmed).toBe(false);

  probeHealthy = false;
  virtualNow = 12_500;
  expect((await postCrash.reconcilePendingWork()).confirmed).toBe(false);
  probeHealthy = true;
  expect(await postCrash.reconcilePendingWork()).toEqual(settled());
  expect(postCrash.hasPendingStopWork()).toBe(false);

  const makePostCrashDiscoveryTracker = (
    listResponse: Record<string, unknown>,
    rawToolNames?: ReadonlySet<string>,
  ) => {
    const tracker = makeTracker(
      async (method, rec) => {
        if (method === "tools/list") return { tools: [] };
        if (isListJobsCall(method, rec)) {
          return listJobsArgsOf(rec).cursor === "page2"
            ? jsonText({ jobs: [{ job_id: "wc_job_page2_queued", status: "queued" }] })
            : listResponse;
        }
        throw new Error(`Unexpected call: ${method}`);
      },
      { rawToolNames, graceMs: 2_000 },
    );
    tracker.adoptPendingState(persistedAfterCrash);
    return tracker;
  };

  const otherRepo = "agent:seattle:other-repo";
  for (const [label, listResponse, tools] of [
    ["nextCursor-page2", jsonText({ jobs: [], nextCursor: "page2" }), undefined],
    ["nested-nextCursor", jsonText({ output: { jobs: [], nextCursor: "page2" } }), undefined],
    ["non-string-nextCursor", jsonText({ jobs: [], nextCursor: 2 }), undefined],
    ["plain-nextCursor", textResult("nextCursor: page2\nNo jobs.\n"), undefined],
    ["plain-status-running", textResult("status: running\nNo jobs.\n"), undefined],
    ["plain-wrong-project", textResult(`project: ${otherRepo}\nNo jobs.\n`), undefined],
    ["json-status-filter", jsonText({ status_filter: "running", jobs: [] }), undefined],
    ["json-filter-obj", jsonText({ filter: { status: "running" }, jobs: [] }), undefined],
    ["json-wrong-filter-proj", jsonText({ filters: { project: otherRepo }, jobs: [] }), undefined],
    ["json-wrong-top-proj", jsonText({ project: otherRepo, jobs: [] }), undefined],
    [
      "json-wrong-row-proj",
      jsonText({ jobs: [{ job_id: "wc_job_other", status: "completed", project: otherRepo }] }),
      undefined,
    ],
    ["truncated", textResult("truncated: true\nNo jobs.\n"), undefined],
    [
      "contradictory-dup",
      textResult("wc_job_dup | queued | sleep 10\nwc_job_dup | completed | sleep 10\n"),
      undefined,
    ],
    ["missing-runtime-tool", textResult("No jobs.\n"), new Set(["observe_jobs"])],
  ] as const) {
    virtualNow = 20_000;
    const tracker = makePostCrashDiscoveryTracker(listResponse, tools);
    virtualNow = 22_500;
    expect((await tracker.reconcilePendingWork()).confirmed, label).toBe(false);
    expect(tracker.exportPendingState().uncertainExecute, label).toBe(true);
    expect(tracker.hasPendingStopWork(), label).toBe(true);
  }

  virtualNow = 30_000;
  const cleanTracker = makePostCrashDiscoveryTracker(
    jsonText({
      filters: { project: WRITE_BINDING.remoteProject },
      jobs: [{ job_id: "wc_job_old", status: "completed", project: WRITE_BINDING.remoteProject }],
    }),
  );
  expect((await cleanTracker.reconcilePendingWork()).confirmed).toBe(false);
  virtualNow = 32_500;
  expect(await cleanTracker.reconcilePendingWork()).toEqual(settled());
  expect(cleanTracker.hasPendingStopWork()).toBe(false);
});

it("reconcilePendingWork stays unsettled on mid-flight adoption and enforces execute and mutation grace windows", async () => {
  let virtualNow = 40_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const midFlightTracker = makeTracker(
    async (method, rec) => {
      if (method === "tools/list") return { tools: [] };
      if (isObserveCall(method, rec)) {
        const ids = ((rec.arguments as { items?: Array<{ job_id: string }> })?.items ?? []).map(
          (i) => i.job_id,
        );
        if (ids.includes("wc_job_first")) {
          entered.resolve();
          await release.promise;
        }
        return textResult(ids.map((id) => observePayload(id, "completed")).join("\n"));
      }
      if (isListJobsCall(method, rec)) return textResult("No jobs.\n");
      throw new Error(`Unexpected call: ${method}`);
    },
    { graceMs: 2_000 },
  );
  adoptOwned(midFlightTracker, ["wc_job_first"]);
  const firstPass = midFlightTracker.reconcilePendingWork();
  await entered.promise;
  adoptOwned(midFlightTracker, ["wc_job_second"], true);
  release.resolve();

  const firstResult = await firstPass;
  expect(firstResult.confirmed).toBe(false);
  expect(firstResult.stoppedJobIds).toEqual(["wc_job_first"]);
  expect(midFlightTracker.exportPendingState().activeJobIds).toEqual(["wc_job_second"]);
  expect(midFlightTracker.exportPendingState().uncertainExecute).toBe(true);

  virtualNow = 42_500;
  expect(await midFlightTracker.reconcilePendingWork()).toEqual(settled("wc_job_second"));
  expect(midFlightTracker.hasPendingStopWork()).toBe(false);

  virtualNow = 50_000;
  let probeHealthy = false;
  const graceTracker = makeTracker(
    async (method, rec) => {
      if (method === "tools/list") return probeHealthy ? { tools: [] } : { is_error: true };
      if (isListJobsCall(method, rec)) return textResult("No jobs.\n");
      throw new Error(`Unexpected call: ${method}`);
    },
    { graceMs: 2_000 },
  );
  for (const kind of ["execute", "mutation"] as const) {
    probeHealthy = false;
    const slot = await graceTracker.acquireWriteSlot(kind, 1_000);
    expect(slot.ok).toBe(true);
    if (!slot.ok) return;
    expect((await graceTracker.reconcilePendingWork()).confirmed, kind).toBe(false);
    if (kind === "execute") graceTracker.endExecute(slot.seq, true);
    else graceTracker.endMutation(slot.seq, true);
    expect((await graceTracker.reconcilePendingWork()).confirmed, kind).toBe(false);
    virtualNow += 2_500;
    expect((await graceTracker.reconcilePendingWork()).confirmed, kind).toBe(false);
    probeHealthy = true;
    expect(await graceTracker.reconcilePendingWork(), kind).toEqual(settled());
    expect(graceTracker.hasPendingStopWork(), kind).toBe(false);
  }
});
