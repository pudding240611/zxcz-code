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
const FULL_CONTROL_TOOLS = new Set(["stop_job", "observe_jobs", "call_runtime_tool"]);
const textResult = (text: string): Record<string, unknown> => ({
  content: [{ type: "text", text }],
});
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
  options?: {
    readonly binding?: RemoteBinding;
    readonly rawToolNames?: ReadonlySet<string>;
    readonly executeRecoveryGraceMs?: number;
    readonly mutationRecoveryGraceMs?: number;
  },
) =>
  createRemoteJobTracker({
    binding: options?.binding ?? WRITE_BINDING,
    rawToolNames: options?.rawToolNames ?? FULL_CONTROL_TOOLS,
    sendControl: (method, params) => sendControl(method, (params ?? {}) as Record<string, unknown>),
    redactIrreversible: (text) => text,
    stopTimeoutMs: 1_000,
    executeRecoveryGraceMs: options?.executeRecoveryGraceMs,
    mutationRecoveryGraceMs: options?.mutationRecoveryGraceMs,
  });

it("reconcilePendingWork is observe-only, coalesces concurrent calls, and settles only on explicit terminal observe_jobs", async () => {
  const calls: Array<{ method: string; name?: unknown }> = [];
  let jobState: "queued" | "running" | "completed" = "queued";
  let releaseObserve!: () => void;
  let observeEntered!: () => void;
  let blockObserve = false;

  const tracker = makeTracker(async (method, rec) => {
    calls.push({ method, name: rec.name });
    if (method === "tools/call" && rec.name === "observe_jobs") {
      if (blockObserve) {
        observeEntered();
        await new Promise<void>((resolve) => {
          releaseObserve = resolve;
        });
      }
      return textResult(
        jobState === "completed"
          ? "completed; exit_code: 0\njob_id: wc_job_active_1\ncommand_execution_state: completed\n"
          : `${jobState}\njob_id: wc_job_active_1\ncommand_execution_state: ${jobState}\n`,
      );
    }
    throw new Error(`Unexpected control call: ${method} ${JSON.stringify(rec)}`);
  });

  tracker.adoptPendingState({
    activeJobIds: ["wc_job_active_1"],
    ownedJobIds: ["wc_job_active_1"],
    uncertainExecute: false,
  });

  const queuedResult = await tracker.reconcilePendingWork();
  expect(queuedResult.confirmed).toBe(false);
  expect(queuedResult.detail).toContain("wc_job_active_1");
  expect(tracker.hasPendingStopWork()).toBe(true);
  expect(calls.some((c) => c.name === "stop_job")).toBe(false);

  // Coalesce concurrent reconciliations while observe_jobs is in flight.
  jobState = "running";
  blockObserve = true;
  const enteredPromise = new Promise<void>((resolve) => {
    observeEntered = resolve;
  });
  const callsBefore = calls.length;
  const p1 = tracker.reconcilePendingWork();
  const p2 = tracker.reconcilePendingWork();
  await enteredPromise;
  releaseObserve();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toEqual(r2);
  expect(r1.confirmed).toBe(false);
  expect(calls.length - callsBefore).toBe(1);
  blockObserve = false;

  // Explicit terminal observation settles without invoking stop_job.
  jobState = "completed";
  expect(await tracker.reconcilePendingWork()).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_active_1"],
  });
  expect(tracker.hasPendingStopWork()).toBe(false);
  expect(calls.some((c) => c.name === "stop_job")).toBe(false);

  // Idle write tracker and read-only tracker are 0-RPC no-ops.
  const callsAfterSettle = calls.length;
  expect(await tracker.reconcilePendingWork()).toEqual({
    attempted: false,
    confirmed: true,
    stoppedJobIds: [],
  });
  expect(calls.length).toBe(callsAfterSettle);

  let readOnlyCalls = 0;
  const roTracker = makeTracker(
    async () => {
      readOnlyCalls += 1;
      return textResult("No jobs.\n");
    },
    { binding: READ_ONLY_BINDING },
  );
  roTracker.adoptPendingState({ activeJobIds: ["wc_job_ro_1"], uncertainExecute: true });
  expect(await roTracker.reconcilePendingWork()).toEqual({
    attempted: false,
    confirmed: true,
    stoppedJobIds: [],
  });
  expect(readOnlyCalls).toBe(0);
});

it("keeps persisted jobs unsettled when observe_jobs is missing, transient, or contradictory (both reconcilePendingWork and stopJobs)", async () => {
  // 1. Missing observe_jobs + empty list_jobs must stay unsettled in BOTH reconcilePendingWork and stopJobs.
  const missingCalls: Array<unknown> = [];
  const missingObserveTracker = makeTracker(
    async (method, rec) => {
      missingCalls.push(rec.name);
      if (method === "tools/call" && rec.name === "stop_job") throw new Error("stop_job failed");
      if (isListJobsCall(method, rec)) return textResult("No jobs.\n");
      throw new Error(`Unexpected call: ${method}`);
    },
    { rawToolNames: new Set(["stop_job", "call_runtime_tool"]) },
  );
  missingObserveTracker.adoptPendingState({
    activeJobIds: ["wc_job_no_obs"],
    ownedJobIds: ["wc_job_no_obs"],
    uncertainExecute: false,
  });

  const recMissing = await missingObserveTracker.reconcilePendingWork();
  expect(recMissing.confirmed).toBe(false);
  expect(recMissing.detail).toContain("observe_jobs is unavailable");
  expect(missingCalls).not.toContain("stop_job");

  const stopMissing = await missingObserveTracker.stopJobs();
  expect(stopMissing.confirmed).toBe(false);
  expect(stopMissing.detail).toContain("observe_jobs is unavailable");
  expect(missingObserveTracker.hasPendingStopWork()).toBe(true);

  // 2. Queued job + failed stop_job + transient observe_jobs error: unfiltered list_jobs surfaces queued job,
  //    and a running-only filtered list_jobs response is rejected.
  for (const mode of ["queued_visible", "filtered_response"] as const) {
    const seenListArgs: Array<Record<string, unknown>> = [];
    const queuedStopTracker = makeTracker(async (method, rec) => {
      if (method === "tools/call" && rec.name === "stop_job") throw new Error("stop_job failed");
      if (method === "tools/call" && rec.name === "observe_jobs") {
        throw markTransientControlTransportError(new Error("HTTP 503"));
      }
      if (isListJobsCall(method, rec)) {
        const listArgs = listJobsArgsOf(rec);
        seenListArgs.push(listArgs);
        if (mode === "filtered_response") {
          return textResult(JSON.stringify({ status_filter: "running", jobs: [] }));
        }
        return textResult(
          listArgs.status === "running" ? "No jobs.\n" : "wc_job_queued_stop | queued | sleep 30\n",
        );
      }
      throw new Error(`Unexpected call: ${method}`);
    });
    queuedStopTracker.adoptPendingState({
      activeJobIds: ["wc_job_queued_stop"],
      ownedJobIds: ["wc_job_queued_stop"],
      uncertainExecute: false,
    });
    expect((await queuedStopTracker.stopJobs()).confirmed, mode).toBe(false);
    expect(queuedStopTracker.hasPendingStopWork(), mode).toBe(true);
    expect(seenListArgs.length, mode).toBeGreaterThan(0);
    for (const args of seenListArgs) expect(args.status, mode).toBeUndefined();
  }

  // 3. Transient observe_jobs errors & malformed payloads in reconcilePendingWork keep lock until explicit terminal.
  let observeMode: "http_503" | "transient_envelope" | "malformed" | "terminal" = "http_503";
  const transientTracker = makeTracker(async (method, rec) => {
    if (method === "tools/call" && rec.name === "observe_jobs") {
      if (observeMode === "http_503") throw markTransientControlTransportError(new Error("503"));
      if (observeMode === "transient_envelope") {
        return textResult(JSON.stringify({ ok: false, error: "wait timed out" }));
      }
      if (observeMode === "malformed") return textResult("completed; exit_code: 0\n");
      return textResult(
        "completed; exit_code: 0\njob_id: wc_job_trans_1\ncommand_execution_state: completed\n",
      );
    }
    if (isListJobsCall(method, rec)) return textResult("No jobs.\n");
    throw new Error(`Unexpected call: ${method}`);
  });
  transientTracker.adoptPendingState({
    activeJobIds: ["wc_job_trans_1"],
    ownedJobIds: ["wc_job_trans_1"],
    uncertainExecute: false,
  });

  expect((await transientTracker.reconcilePendingWork()).confirmed).toBe(false);
  expect(transientTracker.exportPendingState().contradictedJobIds).toBeUndefined();

  observeMode = "transient_envelope";
  expect((await transientTracker.reconcilePendingWork()).confirmed).toBe(false);
  expect(transientTracker.exportPendingState().contradictedJobIds).toBeUndefined();

  observeMode = "malformed";
  expect((await transientTracker.reconcilePendingWork()).confirmed).toBe(false);
  expect(transientTracker.exportPendingState().contradictedJobIds).toEqual(["wc_job_trans_1"]);

  observeMode = "terminal";
  expect(await transientTracker.reconcilePendingWork()).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_trans_1"],
  });
  expect(transientTracker.hasPendingStopWork()).toBe(false);
});

it("keeps an interrupted execute with no job ID uncertain unless unfiltered discovery covers all nonterminal states", async () => {
  // Simulate crash after execute dispatch, before receiving a job ID.
  const preCrashTracker = makeTracker(async () => textResult("No jobs.\n"));
  const slot = await preCrashTracker.acquireWriteSlot("execute", 1_000);
  expect(slot.ok).toBe(true);
  const exported = preCrashTracker.exportPendingState();
  expect(exported.activeJobIds).toEqual([]);
  expect(exported.uncertainExecute).toBe(true);

  const persistedAfterCrash = {
    activeJobIds: exported.activeJobIds,
    uncertainExecute: exported.uncertainExecute,
  };

  // 1. A queued job created by the interrupted execute is discovered via unfiltered list_jobs and holds the lock.
  const listArgumentsSeen: Array<Record<string, unknown>> = [];
  let queuedJobState: "queued" | "completed" = "queued";
  const postCrashTracker = makeTracker(async (method, rec) => {
    if (isListJobsCall(method, rec)) {
      const listArgs = listJobsArgsOf(rec);
      listArgumentsSeen.push(listArgs);
      if (listArgs.status === "running") return textResult("No jobs.\n");
      return textResult(`wc_job_crash_q1 | ${queuedJobState} | sleep 30\n`);
    }
    if (method === "tools/call" && rec.name === "observe_jobs") {
      return textResult(
        queuedJobState === "completed"
          ? "completed; exit_code: 0\njob_id: wc_job_crash_q1\ncommand_execution_state: completed\n"
          : "queued\njob_id: wc_job_crash_q1\ncommand_execution_state: queued\n",
      );
    }
    throw new Error(`Unexpected call: ${method}`);
  });
  postCrashTracker.adoptPendingState(persistedAfterCrash);

  const firstAttempt = await postCrashTracker.reconcilePendingWork();
  expect(firstAttempt.confirmed).toBe(false);
  expect(firstAttempt.detail).toContain("wc_job_crash_q1");
  expect(postCrashTracker.exportPendingState().activeJobIds).toContain("wc_job_crash_q1");
  expect(listArgumentsSeen).toEqual([{ project: WRITE_BINDING.remoteProject }]);

  queuedJobState = "completed";
  expect(await postCrashTracker.reconcilePendingWork()).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_crash_q1"],
  });
  expect(postCrashTracker.hasPendingStopWork()).toBe(false);

  // 2. Filtered, wrong-project, truncated, contradictory, or unavailable discovery keeps uncertainExecute unsettled.
  const rejectedListings: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["plain-status-running", textResult("status: running\nNo jobs.\n")],
    ["plain-wrong-project", textResult("project: agent:seattle:other-repo\nNo jobs.\n")],
    ["json-status-filter", textResult(JSON.stringify({ status_filter: "running", jobs: [] }))],
    ["json-filter-object", textResult(JSON.stringify({ filter: { status: "running" }, jobs: [] }))],
    [
      "json-wrong-filter-project",
      textResult(JSON.stringify({ filters: { project: "agent:seattle:other-repo" }, jobs: [] })),
    ],
    [
      "json-wrong-top-project",
      textResult(JSON.stringify({ project: "agent:seattle:other-repo", jobs: [] })),
    ],
    [
      "json-wrong-row-project",
      textResult(
        JSON.stringify({
          jobs: [
            { job_id: "wc_job_other", status: "completed", project: "agent:seattle:other-repo" },
          ],
        }),
      ),
    ],
    ["truncated", textResult("truncated: true\nNo jobs.\n")],
    [
      "contradictory-duplicate",
      textResult("wc_job_dup | queued | sleep 10\nwc_job_dup | completed | sleep 10\n"),
    ],
  ];
  for (const [label, listResponse] of rejectedListings) {
    const tracker = makeTracker(async (method, rec) => {
      if (isListJobsCall(method, rec)) return listResponse;
      throw new Error(`Unexpected call (${label}): ${method}`);
    });
    tracker.adoptPendingState(persistedAfterCrash);
    expect((await tracker.reconcilePendingWork()).confirmed, label).toBe(false);
    expect(tracker.exportPendingState().uncertainExecute, label).toBe(true);
  }

  const noListTracker = makeTracker(async () => textResult("No jobs.\n"), {
    rawToolNames: new Set(["observe_jobs"]),
  });
  noListTracker.adoptPendingState(persistedAfterCrash);
  expect((await noListTracker.reconcilePendingWork()).confirmed).toBe(false);
  expect(noListTracker.exportPendingState().uncertainExecute).toBe(true);

  // 3. Complete unfiltered listing with matching project metadata and zero nonterminal jobs settles uncertainExecute.
  const cleanTracker = makeTracker(async (method, rec) => {
    if (isListJobsCall(method, rec)) {
      return textResult(
        JSON.stringify({
          filters: { project: WRITE_BINDING.remoteProject },
          jobs: [
            { job_id: "wc_job_old", status: "completed", project: WRITE_BINDING.remoteProject },
          ],
        }),
      );
    }
    throw new Error(`Unexpected call: ${method}`);
  });
  cleanTracker.adoptPendingState(persistedAfterCrash);
  expect(await cleanTracker.reconcilePendingWork()).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: [],
  });
  expect(cleanTracker.hasPendingStopWork()).toBe(false);
});

it("reconcilePendingWork stays unsettled when new active jobs or uncertainty are adopted while observe_jobs is pending", async () => {
  let observeEntered!: () => void;
  let releaseObserve!: () => void;
  const entered = new Promise<void>((resolve) => {
    observeEntered = resolve;
  });
  const tracker = makeTracker(async (method, rec) => {
    if (method === "tools/call" && rec.name === "observe_jobs") {
      const items = ((rec.arguments as { items?: Array<{ job_id: string }> })?.items ?? []).map(
        (i) => i.job_id,
      );
      if (items.includes("wc_job_first")) {
        observeEntered();
        await new Promise<void>((resolve) => {
          releaseObserve = resolve;
        });
      }
      return textResult(
        items
          .map((id) => `completed; exit_code: 0\njob_id: ${id}\ncommand_execution_state: completed`)
          .join("\n\n"),
      );
    }
    if (isListJobsCall(method, rec)) return textResult("No jobs.\n");
    throw new Error(`Unexpected call: ${method}`);
  });

  tracker.adoptPendingState({ activeJobIds: ["wc_job_first"], uncertainExecute: false });
  const reconcilePromise = tracker.reconcilePendingWork();
  await entered;
  // Adopt a second active job and new execute uncertainty while observe_jobs for wc_job_first is in flight.
  tracker.adoptPendingState({ activeJobIds: ["wc_job_second"], uncertainExecute: true });
  releaseObserve();

  const firstResult = await reconcilePromise;
  expect(firstResult.confirmed).toBe(false);
  expect(firstResult.stoppedJobIds).toEqual(["wc_job_first"]);
  expect(tracker.hasPendingStopWork()).toBe(true);
  expect(tracker.exportPendingState().activeJobIds).toEqual(["wc_job_second"]);
  expect(tracker.exportPendingState().uncertainExecute).toBe(true);

  // Follow-up reconciliation observes wc_job_second and clears uncertainty cleanly.
  expect(await tracker.reconcilePendingWork()).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_second"],
  });
  expect(tracker.hasPendingStopWork()).toBe(false);
});

it("reconcilePendingWork enforces execute and mutation grace windows and in-flight settlement", async () => {
  let virtualNow = 50_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    let probeHealthy = false;
    const tracker = makeTracker(
      async (method, rec) => {
        if (method === "tools/list") {
          return probeHealthy ? { tools: [] } : { is_error: true, tools: [] };
        }
        if (isListJobsCall(method, rec)) return textResult("No jobs.\n");
        throw new Error(`Unexpected call: ${method}`);
      },
      { executeRecoveryGraceMs: 2_000, mutationRecoveryGraceMs: 2_000 },
    );

    const execSlot = await tracker.acquireWriteSlot("execute", 1_000);
    expect(execSlot.ok).toBe(true);
    if (!execSlot.ok) return;
    expect((await tracker.reconcilePendingWork()).confirmed).toBe(false);

    tracker.endExecute(execSlot.seq, true);
    expect((await tracker.reconcilePendingWork()).confirmed).toBe(false);

    virtualNow = 52_500;
    expect((await tracker.reconcilePendingWork()).confirmed).toBe(false);

    probeHealthy = true;
    expect(await tracker.reconcilePendingWork()).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    expect(tracker.hasPendingStopWork()).toBe(false);

    probeHealthy = false;
    const mutSlot = await tracker.acquireWriteSlot("mutation", 1_000);
    expect(mutSlot.ok).toBe(true);
    if (!mutSlot.ok) return;
    expect((await tracker.reconcilePendingWork()).confirmed).toBe(false);

    tracker.endMutation(mutSlot.seq, true);
    expect((await tracker.reconcilePendingWork()).confirmed).toBe(false);

    virtualNow = 55_000;
    expect((await tracker.reconcilePendingWork()).confirmed).toBe(false);

    probeHealthy = true;
    expect(await tracker.reconcilePendingWork()).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    expect(tracker.hasPendingStopWork()).toBe(false);
  } finally {
    nowSpy.mockRestore();
  }
});
