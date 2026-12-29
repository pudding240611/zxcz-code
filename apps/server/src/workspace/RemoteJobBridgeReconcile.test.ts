import { expect, it, vi } from "vite-plus/test";
import type { RemoteBinding } from "./RemoteBinding.ts";
import { createRemoteJobTracker, markTransientControlTransportError } from "./RemoteJobBridge.ts";

type Obj = Record<string, unknown>;
type Resp = Promise<Obj> | Obj;
const PROJECT = "agent:seattle:reconcile-repo";
const WRITE: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: PROJECT,
  runnerId: "seattle",
  access: "write",
};
const ALL_TOOLS = new Set(["stop_job", "observe_jobs", "list_jobs", "fence_execution_requests"]);
const ok = (...ids: string[]) => ({ attempted: true, confirmed: true, stoppedJobIds: ids });
const sc = (output: Obj, success = true, error: string | null = null, text = "ok"): Obj => ({
  structuredContent: { success, output, error },
  content: [{ type: "text", text }],
});
const job = (
  job_id: string,
  lifecycle:
    | "queued"
    | "agent_queued"
    | "started"
    | "running"
    | "stop_requested"
    | "completed"
    | "stopped" = "running",
  recovery: "none" | "recovering" = "none",
  project = PROJECT,
) => ({
  job_id,
  project,
  lifecycle,
  terminal: recovery === "none" && (lifecycle === "completed" || lifecycle === "stopped"),
  server_recovery_state: recovery,
});
const obsItems = (
  entries: ReadonlyArray<{
    readonly job_id: string;
    readonly lifecycle: "queued" | "running" | "completed" | "stopped" | "timed_out";
    readonly recovery?: "none" | "recovering";
    readonly success?: boolean;
  }>,
): Obj =>
  sc({
    items: entries.map((entry, index) => {
      const recovery = entry.recovery ?? "none";
      const terminal =
        recovery === "none" &&
        (entry.lifecycle === "completed" ||
          entry.lifecycle === "stopped" ||
          entry.lifecycle === "timed_out");
      return entry.success === false
        ? { index, job_id: entry.job_id, success: false, output: null, error: "missing" }
        : {
            index,
            job_id: entry.job_id,
            success: true,
            output: {
              job_id: entry.job_id,
              lifecycle: entry.lifecycle,
              terminal,
              server_recovery_state: recovery,
            },
          };
    }),
  });
const stopResp = (
  job_id: string,
  statusAfter: "stop_requested" | "stopped" | "recovering",
  project = PROJECT,
): Obj =>
  sc({
    job_id,
    project,
    status_before: "running",
    status_after: statusAfter,
    terminal: statusAfter === "stopped",
    server_recovery_state: statusAfter === "recovering" ? "recovering" : "none",
    stop_effect: "requested",
  });
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const makeMock = (
  h: {
    list?: (a: Obj) => Resp;
    fence?: (a: Obj) => Resp;
    observe?: (ids: string[]) => Resp;
    stop?: (id: string, a: Obj) => Resp;
    probe?: () => Resp;
  },
  tools: ReadonlySet<string> = ALL_TOOLS,
  binding: RemoteBinding = WRITE,
) => {
  const calls: string[] = [];
  const tracker = createRemoteJobTracker({
    binding,
    rawToolNames: tools,
    sendControl: async (method, raw) => {
      const { name = method, arguments: args = {} } = (raw ?? {}) as {
        name?: string;
        arguments?: Obj;
      };
      calls.push(name);
      if (method === "tools/list") return h.probe ? h.probe() : { tools: [] };
      if (name === "observe_jobs" && h.observe) {
        return h.observe(((args.items as Array<{ job_id: string }>) ?? []).map((i) => i.job_id));
      }
      if (name === "stop_job" && h.stop) return h.stop(String(args.job_id ?? ""), args);
      if (name === "list_jobs") {
        return h.list
          ? h.list(args)
          : sc({ jobs: [], count: 0, matched_count: 0, truncated: false });
      }
      if (name === "fence_execution_requests") {
        if (h.fence) return h.fence(args);
        const items = ((args.items as Array<{ client_request_id: string }>) ?? []).map((entry) => ({
          client_request_id: entry.client_request_id,
          status: "fenced_not_admitted",
        }));
        return sc({ project: PROJECT, current_admission_seq: 10, min_retained_seq: 0, items });
      }
      throw new Error(`Unexpected call: ${name}`);
    },
    redactIrreversible: (t) => t,
    stopTimeoutMs: 1_000,
    executeRecoveryGraceMs: 2_000,
    mutationRecoveryGraceMs: 2_000,
  });
  return { tracker, calls };
};

type Tracker = ReturnType<typeof makeMock>["tracker"];
const adoptOwned = (t: Tracker, ids: ReadonlyArray<string>, uncertainExecute = false) =>
  t.adoptPendingState({ activeJobIds: ids, ownedJobIds: ids, uncertainExecute });
const recOk = async (t: Tracker) => (await t.reconcilePendingWork()).confirmed;

it("reconcilePendingWork is observe-only, coalesces calls, handles mid-flight adoption, and settles on terminal observe_jobs", async () => {
  let now = 40_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
  let state: "queued" | "running" | "completed" = "queued";
  let gate: { in: PromiseWithResolvers<void>; out: PromiseWithResolvers<void> } | null = null;
  const { tracker, calls } = makeMock({
    observe: async (ids) => {
      if (gate) {
        gate.in.resolve();
        await gate.out.promise;
      }
      return obsItems(ids.map((job_id) => ({ job_id, lifecycle: state })));
    },
  });
  adoptOwned(tracker, ["wc_job_a1"]);
  expect((await tracker.reconcilePendingWork()).detail).toContain("wc_job_a1");

  state = "completed";
  gate = { in: Promise.withResolvers(), out: Promise.withResolvers() };
  const before = calls.length;
  const [p1, p2] = [tracker.reconcilePendingWork(), tracker.reconcilePendingWork()];
  await gate.in.promise;
  adoptOwned(tracker, ["wc_job_a2"], true);
  gate.out.resolve();
  gate = null;
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toEqual(r2);
  expect(r1).toMatchObject({ confirmed: false, stoppedJobIds: ["wc_job_a1"] });
  expect(calls.length - before).toBe(1);

  now = 42_500;
  expect(await tracker.reconcilePendingWork()).toEqual(ok("wc_job_a2"));
  expect(calls).not.toContain("stop_job");
  expect((await tracker.reconcilePendingWork()).attempted).toBe(false);

  const ro = makeMock({}, ALL_TOOLS, { ...WRITE, access: "read-only" });
  ro.tracker.adoptPendingState({ activeJobIds: ["wc_job_ro"], uncertainExecute: true });
  expect([(await ro.tracker.reconcilePendingWork()).attempted, ro.calls]).toEqual([false, []]);
});

it("fails closed on missing observe_jobs, truncated list_jobs, recovering jobs, and malformed observe results", async () => {
  const failStop = () => Promise.reject(new Error("stop"));
  const missing = makeMock({ stop: failStop }, new Set(["stop_job", "list_jobs"]));
  adoptOwned(missing.tracker, ["wc_job_no_obs"]);
  const m = missing.tracker;
  expect((await m.reconcilePendingWork()).detail).toContain("observe_jobs is unavailable");
  expect(missing.calls).not.toContain("stop_job");
  expect((await m.stopJobs()).detail).toContain("observe_jobs is unavailable");

  let obsMode: "503" | "malformed" | "recovering" | "done" = "503";
  const trans = makeMock({
    observe: () => {
      if (obsMode === "503") throw markTransientControlTransportError(new Error("503"));
      if (obsMode === "malformed")
        return sc({ items: [{ index: 0, job_id: "wc_job_t1", success: true, output: {} }] });
      if (obsMode === "recovering") {
        return obsItems([{ job_id: "wc_job_t1", lifecycle: "running", recovery: "recovering" }]);
      }
      return obsItems([{ job_id: "wc_job_t1", lifecycle: "completed" }]);
    },
  });
  adoptOwned(trans.tracker, ["wc_job_t1"]);
  expect(await recOk(trans.tracker)).toBe(false);
  expect(trans.tracker.exportPendingState().contradictedJobIds).toBeUndefined();
  obsMode = "malformed";
  expect(await recOk(trans.tracker)).toBe(false);
  expect(trans.tracker.exportPendingState().contradictedJobIds).toEqual(["wc_job_t1"]);
  obsMode = "recovering";
  expect(await recOk(trans.tracker)).toBe(false);
  obsMode = "done";
  expect(await trans.tracker.reconcilePendingWork()).toEqual(ok("wc_job_t1"));

  const queries: Obj[] = [];
  const stopped: string[] = [];
  let hiddenDone = false;
  const trunc = makeMock({
    list: (a) => {
      queries.push(a);
      return sc({
        jobs: hiddenDone ? [] : [job("wc_job_hidden", "running")],
        count: hiddenDone ? 0 : 1,
        matched_count: hiddenDone ? 101 : 101,
        truncated: true,
      });
    },
    stop: (id, args) => {
      expect(args.confirm).toBe(true);
      stopped.push(id);
      hiddenDone ||= id === "wc_job_hidden";
      return stopResp(id, "stop_requested");
    },
    observe: (ids) =>
      obsItems(ids.map((job_id) => ({ job_id, lifecycle: hiddenDone ? "completed" : "running" }))),
  });
  trunc.tracker.adoptPendingState({ activeJobIds: [], uncertainExecute: true });
  expect(await recOk(trunc.tracker)).toBe(false);
  expect(queries).toEqual([{ project: PROJECT, status: "active", limit: 100 }]);
  const sr = await trunc.tracker.stopJobs();
  expect(sr).toMatchObject({ confirmed: false, stoppedJobIds: ["wc_job_hidden"] });
  expect(stopped).toEqual(["wc_job_hidden"]);
  expect(trunc.tracker.hasPendingStopWork()).toBe(true);
});

it("settles pendingExecutions via fence_execution_requests statuses atomically", async () => {
  const cases = [
    ["fenced_not_admitted", true, []],
    ["completed_sync", true, []],
    ["rejected_pre_dispatch", true, []],
    ["fenced_cancelled", true, []],
    ["admitted_uncertain", false, []],
    ["evicted_unknown", false, []],
  ] as const;
  for (const [status, expectConfirmed, expectedStopped] of cases) {
    const { tracker, calls } = makeMock({
      fence: (args) => {
        const items = (
          args.items as Array<{ client_request_id: string; sent_after_seq: number }>
        ).map((entry) => ({
          client_request_id: entry.client_request_id,
          status,
        }));
        return sc({ project: PROJECT, current_admission_seq: 55, min_retained_seq: 1, items });
      },
    });
    tracker.adoptPendingState({
      activeJobIds: [],
      uncertainExecute: true,
      pendingExecutions: [{ clientRequestId: `zxcz_exec_${status}`, sentAfterSeq: 40 }],
    });
    const res = await tracker.reconcilePendingWork();
    expect(res.confirmed, status).toBe(expectConfirmed);
    expect(res.stoppedJobIds, status).toEqual(expectedStopped);
    expect(calls, status).toContain("fence_execution_requests");
    if (expectConfirmed) {
      expect(calls, status).not.toContain("list_jobs");
      expect(tracker.hasPendingStopWork(), status).toBe(false);
    }
  }

  // job_assigned adopts the job immediately and settles once observe_jobs reports terminal.
  let assignedState: "running" | "completed" = "running";
  const assigned = makeMock({
    fence: (args) =>
      sc({
        project: PROJECT,
        current_admission_seq: 60,
        min_retained_seq: 0,
        items: (args.items as Array<{ client_request_id: string }>).map((entry) => ({
          client_request_id: entry.client_request_id,
          status: "job_assigned",
          job_id: "wc_job_fenced_1",
        })),
      }),
    observe: (ids) => obsItems(ids.map((job_id) => ({ job_id, lifecycle: assignedState }))),
  });
  assigned.tracker.adoptPendingState({
    activeJobIds: [],
    uncertainExecute: true,
    pendingExecutions: [{ clientRequestId: "zxcz_exec_assigned", sentAfterSeq: 40 }],
  });
  expect((await assigned.tracker.reconcilePendingWork()).confirmed).toBe(false);
  expect(assigned.tracker.exportPendingState().activeJobIds).toEqual(["wc_job_fenced_1"]);
  expect(assigned.tracker.exportPendingState().pendingExecutions).toBeUndefined();
  assignedState = "completed";
  expect(await assigned.tracker.reconcilePendingWork()).toEqual(ok("wc_job_fenced_1"));
});

it("handles no-job-ID interrupted executes, direct list_jobs validation, and clock-reset grace rebasing", async () => {
  const WEEK = 7 * 24 * 60 * 60 * 1_000;
  let now = 10_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
  const persisted = { activeJobIds: [], uncertainExecute: true };

  const ps = { phase: "empty", ok: false, probes: 0, bump: 0 };
  const post = makeMock({
    probe: () => ((ps.probes += 1), ps.ok ? { tools: [] } : { is_error: true }),
    list: () => {
      now += ps.bump;
      ps.bump = 0;
      return sc({
        jobs: ps.phase === "queued" ? [job("wc_job_q1", "queued")] : [],
        count: ps.phase === "queued" ? 1 : 0,
        matched_count: ps.phase === "queued" ? 1 : 0,
        truncated: false,
      });
    },
    observe: (ids) =>
      obsItems(
        ids.map((job_id) => ({
          job_id,
          lifecycle: ps.phase === "completed" ? "completed" : "queued",
        })),
      ),
  }).tracker;
  post.adoptPendingState(persisted);
  expect([await recOk(post), ps.probes]).toEqual([false, 0]);
  now = 10_500;
  ps.phase = "queued";
  expect((await post.reconcilePendingWork()).detail).toContain("wc_job_q1");
  now = 11_000;
  ps.phase = "completed";
  expect((await post.reconcilePendingWork()).stoppedJobIds).toEqual(["wc_job_q1"]);
  ps.ok = true;
  now = 11_950;
  ps.bump = 100;
  expect(await recOk(post)).toBe(false);
  ps.ok = false;
  now = 12_500;
  expect(await recOk(post)).toBe(false);
  ps.ok = true;
  expect(await post.reconcilePendingWork()).toEqual(ok());

  const other = "agent:seattle:other-repo";
  const bad: ReadonlyArray<readonly [string, Obj, ReadonlySet<string>?]> = [
    ["truncated", sc({ jobs: [], count: 0, matched_count: 101, truncated: true })],
    ["missing-truncated", sc({ jobs: [], count: 0 })],
    [
      "wrong-project-row",
      sc({ jobs: [job("wc_job_old", "running", "none", other)], truncated: false }),
    ],
    [
      "recovering-row",
      sc({ jobs: [job("wc_job_rec", "running", "recovering")], truncated: false }),
    ],
    ["missing-sc", { content: [{ type: "text", text: "No jobs." }] }],
    ["no-list-jobs", sc({ jobs: [], truncated: false }), new Set(["observe_jobs"])],
  ];
  for (const [label, resp, tools] of bad) {
    now = 20_000;
    const { tracker } = makeMock({ list: () => resp }, tools);
    tracker.adoptPendingState(persisted);
    now = 22_500;
    expect(await recOk(tracker), label).toBe(false);
  }

  type Snap = Parameters<Tracker["adoptPendingState"]>[0];
  const check = async (
    snap: Snap,
    [t0, t1, t2]: [number, number, number],
    lbl: string,
    g = false,
  ) => {
    let okProbe = !g;
    now = t0;
    const { tracker: dst } = makeMock({
      probe: () => (okProbe ? { tools: [] } : { is_error: true }),
    });
    dst.adoptPendingState(snap);
    now = t1;
    expect(await recOk(dst), `${lbl}-before`).toBe(false);
    now = t2;
    if (g) {
      expect(await recOk(dst), `${lbl}-probe`).toBe(false);
      okProbe = true;
    }
    expect(await dst.reconcilePendingWork(), `${lbl}-after`).toEqual(ok());
  };
  for (const kind of ["execute", "mutation"] as const) {
    now = WEEK;
    const { tracker: src } = makeMock({});
    const slot = await src.acquireWriteSlot(kind, 1_000);
    if (!slot.ok) throw new Error(kind);
    if (kind === "execute") src.endExecute(slot.seq, true);
    else src.endMutation(slot.seq, true);
    const liveSnap = src.exportPendingState();
    now = WEEK + 1_500;
    await check(liveSnap, [WEEK + 1_500, WEEK + 1_999, WEEK + 2_001], `live-${kind}`);
    await check(clone(src.exportPendingState()), [100, 599, 601], `json-${kind}`, true);
  }

  // Overlapping reconcile and stopJobs returning late active/malformed results must not clear state.
  let cStep = 0;
  const sg = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
  const conc = makeMock({
    stop: (id) => stopResp(id, "stop_requested"),
    observe: async (ids) => {
      if (++cStep === 1) {
        sg.in.resolve();
        await sg.out.promise;
        return sc({ items: [{ index: 0, job_id: "wc_job_conc", success: true, output: {} }] });
      }
      return obsItems(
        ids.map((job_id) => ({ job_id, lifecycle: cStep === 2 ? "completed" : "running" })),
      );
    },
  }).tracker;
  adoptOwned(conc, ["wc_job_conc"]);
  const stopP = conc.stopJobs();
  await sg.in.promise;
  expect(await conc.reconcilePendingWork()).toEqual(ok("wc_job_conc"));
  sg.out.resolve();
  expect((await stopP).confirmed).toBe(false);
  expect(conc.hasPendingStopWork()).toBe(true);
  expect((await conc.reconcilePendingWork()).confirmed).toBe(false);
});

it("ignores stale active observations from a reconcilePendingWork superseded by stopJobs", async () => {
  const reconcileObserveStarted = Promise.withResolvers<void>();
  const releaseReconcileObserve = Promise.withResolvers<void>();
  let observeCall = 0;
  let stopped = false;
  const { tracker } = makeMock({
    stop: (id) => {
      stopped = true;
      return stopResp(id, "stop_requested");
    },
    observe: async (ids) => {
      observeCall += 1;
      if (observeCall === 1) {
        reconcileObserveStarted.resolve();
        await releaseReconcileObserve.promise;
        return obsItems(ids.map((job_id) => ({ job_id, lifecycle: "running" })));
      }
      return obsItems(
        ids.map((job_id) => ({ job_id, lifecycle: stopped ? "completed" : "running" })),
      );
    },
  });
  adoptOwned(tracker, ["wc_job_sup_1"]);

  const reconcilePromise = tracker.reconcilePendingWork();
  await reconcileObserveStarted.promise;
  const stopPromise = tracker.stopJobs();
  expect((await stopPromise).confirmed).toBe(true);
  expect(tracker.hasPendingStopWork()).toBe(false);

  releaseReconcileObserve.resolve();
  const reconcileResult = await reconcilePromise;
  expect(reconcileResult.confirmed).toBe(false);
  expect(tracker.hasPendingStopWork()).toBe(false);
});

it("recovers legacy hasInFlightExecute state without pendingExecutions only after grace + clean list_jobs + probe", async () => {
  let now = 10_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
  let probeOk = false;
  const { tracker, calls } = makeMock({
    probe: () => (probeOk ? { tools: [] } : { is_error: true }),
    list: () => sc({ jobs: [], count: 0, matched_count: 0, truncated: false }),
  });
  tracker.adoptPendingState({
    activeJobIds: [],
    uncertainExecute: true,
    hasInFlightExecute: true,
  });
  expect(await recOk(tracker)).toBe(false);
  now = 12_500;
  expect(await recOk(tracker)).toBe(false);
  expect(calls).toContain("list_jobs");
  expect(calls).not.toContain("fence_execution_requests");
  probeOk = true;
  expect(await tracker.reconcilePendingWork()).toEqual(ok());
});

it("retains unresolved items when >32 pendingExecutions fence batching fails mid-way and retries only remaining items", async () => {
  const seenBatches: Array<Array<string>> = [];
  let failSecondBatch = true;
  const { tracker } = makeMock({
    fence: (args) => {
      const items = args.items as Array<{ client_request_id: string }>;
      seenBatches.push(items.map((item) => item.client_request_id));
      if (items.length < 32 && failSecondBatch) {
        failSecondBatch = false;
        throw markTransientControlTransportError(new Error("timeout on batch 2"));
      }
      return sc({
        project: PROJECT,
        current_admission_seq: 100,
        min_retained_seq: 0,
        items: items.map((item) => ({
          client_request_id: item.client_request_id,
          status: "fenced_not_admitted",
        })),
      });
    },
  });
  const pendingExecutions = Array.from({ length: 40 }, (_, index) => ({
    clientRequestId: `zxcz_exec_batch_${index}`,
    sentAfterSeq: 50,
  }));
  tracker.adoptPendingState({
    activeJobIds: [],
    uncertainExecute: true,
    pendingExecutions,
  });

  const first = await tracker.reconcilePendingWork();
  expect(first.confirmed).toBe(false);
  expect(seenBatches.map((b) => b.length)).toEqual([32, 8]);
  expect(tracker.exportPendingState().pendingExecutions?.map((p) => p.clientRequestId)).toEqual(
    pendingExecutions.slice(32).map((p) => p.clientRequestId),
  );

  const second = await tracker.reconcilePendingWork();
  expect(second.confirmed).toBe(true);
  expect(seenBatches.map((b) => b.length)).toEqual([32, 8, 8]);
  expect(tracker.exportPendingState().pendingExecutions).toBeUndefined();
});

it("batches observe_jobs in groups of 8 and isolates per-item and whole-batch non-transient failures", async () => {
  const seenObserveBatches: Array<Array<string>> = [];
  const { tracker } = makeMock({
    observe: (ids) => {
      seenObserveBatches.push([...ids]);
      return sc({
        items: ids.map((job_id) => ({
          job_id,
          success: true,
          output: { job_id, lifecycle: "completed", terminal: true, server_recovery_state: "none" },
        })),
      });
    },
  });
  const tenJobs = Array.from({ length: 10 }, (_, i) => `wc_job_b_${i}`);
  adoptOwned(tracker, tenJobs);

  const settled = await tracker.reconcilePendingWork();
  expect(settled.confirmed).toBe(true);
  expect(seenObserveBatches.map((b) => b.length)).toEqual([8, 2]);
  expect(settled.stoppedJobIds).toEqual(tenJobs);

  // Per-item failure inside a batch of 8 settles the 7 healthy jobs and leaves only the bad one unresolved.
  const { tracker: partialTracker } = makeMock({
    observe: (ids) =>
      sc({
        items: ids.map((job_id) =>
          job_id === "wc_job_bad_3"
            ? { job_id, success: false, error: "not_found" }
            : {
                job_id,
                success: true,
                output: {
                  job_id,
                  lifecycle: "completed",
                  terminal: true,
                  server_recovery_state: "none",
                },
              },
        ),
      }),
  });
  const eightJobs = Array.from({ length: 8 }, (_, i) =>
    i === 3 ? "wc_job_bad_3" : `wc_job_ok_${i}`,
  );
  adoptOwned(partialTracker, eightJobs);
  const partialRes = await partialTracker.reconcilePendingWork();
  expect(partialRes.confirmed).toBe(false);
  expect(partialRes.stoppedJobIds).toHaveLength(7);
  expect(partialTracker.exportPendingState().activeJobIds).toEqual(["wc_job_bad_3"]);

  // Whole-batch non-transient failure degrades to single-item probes so healthy peers still settle.
  const degradeBatches: Array<Array<string>> = [];
  const { tracker: degradeTracker } = makeMock({
    observe: (ids) => {
      degradeBatches.push([...ids]);
      if (ids.length > 1) {
        return {
          isError: true,
          structuredContent: { success: false, error: "invalid_argument", output: {} },
        };
      }
      const id = ids[0]!;
      if (id === "wc_job_poison") {
        return {
          isError: true,
          structuredContent: { success: false, error: "invalid_argument", output: {} },
        };
      }
      return sc({
        items: [
          {
            job_id: id,
            success: true,
            output: {
              job_id: id,
              lifecycle: "completed",
              terminal: true,
              server_recovery_state: "none",
            },
          },
        ],
      });
    },
  });
  adoptOwned(degradeTracker, ["wc_job_healthy_1", "wc_job_poison", "wc_job_healthy_2"]);
  const degradeRes = await degradeTracker.reconcilePendingWork();
  expect(degradeRes.confirmed).toBe(false);
  expect(degradeRes.stoppedJobIds).toEqual(["wc_job_healthy_1", "wc_job_healthy_2"]);
  expect(degradeTracker.exportPendingState().activeJobIds).toEqual(["wc_job_poison"]);
  expect(degradeBatches).toEqual([
    ["wc_job_healthy_1", "wc_job_poison", "wc_job_healthy_2"],
    ["wc_job_healthy_1"],
    ["wc_job_poison"],
    ["wc_job_healthy_2"],
  ]);

  // Output-budget truncation (output_truncated: true) re-probes omitted healthy jobs without marking them contradicted.
  const truncatedBatches: Array<Array<string>> = [];
  const { tracker: truncatedTracker } = makeMock({
    observe: (ids) => {
      truncatedBatches.push([...ids]);
      const returned = ids.length > 5 ? ids.slice(0, 5) : ids;
      return sc({
        output_truncated: ids.length > 5,
        items: returned.map((job_id) => ({
          job_id,
          success: true,
          output: { job_id, lifecycle: "completed", terminal: true, server_recovery_state: "none" },
        })),
      });
    },
  });
  const eightBudgetJobs = Array.from({ length: 8 }, (_, i) => `wc_job_trunc_${i}`);
  adoptOwned(truncatedTracker, eightBudgetJobs);
  const truncRes = await truncatedTracker.reconcilePendingWork();
  expect(truncRes.confirmed).toBe(true);
  expect(truncRes.stoppedJobIds).toEqual(eightBudgetJobs);
  expect(truncatedBatches.map((b) => b.length)).toEqual([8, 3]);

  // Multi-item batches harvest terminal peers with wait_secs=0 first and only wait on active peers
  // with headroom below the client RPC timeout.
  const observeCalls: Array<{ ids: string[]; waitSecs: unknown; wakeOn: unknown }> = [];
  const waitTracker = createRemoteJobTracker({
    binding: WRITE,
    rawToolNames: ALL_TOOLS,
    sendControl: async (method, raw) => {
      const { name = method, arguments: args = {} } = (raw ?? {}) as {
        name?: string;
        arguments?: Obj;
      };
      if (name === "observe_jobs") {
        const ids = ((args.items as Array<{ job_id: string }>) ?? []).map((i) => i.job_id);
        observeCalls.push({ ids, waitSecs: args.wait_secs, wakeOn: args.wake_on });
        return sc({
          items: ids.map((job_id) => ({
            job_id,
            success: true,
            output: {
              job_id,
              lifecycle: job_id === "wc_job_slow" && args.wait_secs === 0 ? "running" : "completed",
              terminal: !(job_id === "wc_job_slow" && args.wait_secs === 0),
              server_recovery_state: "none",
            },
          })),
        });
      }
      if (name === "list_jobs") {
        return sc({ jobs: [], count: 0, matched_count: 0, truncated: false });
      }
      throw new Error(`Unexpected call: ${name}`);
    },
    redactIrreversible: (t) => t,
    stopTimeoutMs: 5_000,
    executeRecoveryGraceMs: 2_000,
    mutationRecoveryGraceMs: 2_000,
  });
  adoptOwned(waitTracker, ["wc_job_fast_1", "wc_job_slow", "wc_job_fast_2"]);
  const waitRes = await waitTracker.reconcilePendingWork();
  expect(waitRes.confirmed).toBe(true);
  expect(waitRes.stoppedJobIds).toEqual(["wc_job_fast_1", "wc_job_fast_2", "wc_job_slow"]);
  expect(observeCalls[0]).toEqual({
    ids: ["wc_job_fast_1", "wc_job_slow", "wc_job_fast_2"],
    waitSecs: 0,
    wakeOn: "any_terminal",
  });
  expect(observeCalls[1]?.ids).toEqual(["wc_job_slow"]);
  expect(Number(observeCalls[1]?.waitSecs)).toBeGreaterThanOrEqual(1);
  expect(Number(observeCalls[1]?.waitSecs)).toBeLessThanOrEqual(3);
});
