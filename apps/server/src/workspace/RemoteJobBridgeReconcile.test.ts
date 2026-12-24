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
const ALL_TOOLS = new Set(["stop_job", "observe_jobs", "call_runtime_tool"]);
const ok = (...ids: string[]) => ({ attempted: true, confirmed: true, stoppedJobIds: ids });
const txt = (text: string): Obj => ({ content: [{ type: "text", text }] });
const json = (v: unknown) => txt(JSON.stringify(v));
const job = (job_id: string, status: string, project = PROJECT) => ({ job_id, status, project });
const obs = (id: string, st: "queued" | "running" | "completed") =>
  `${st === "completed" ? "completed; exit_code: 0" : st}\njob_id: ${id}\ncommand_execution_state: ${st}\n`;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const makeMock = (
  h: {
    list?: (a: Obj) => Resp;
    observe?: (ids: string[]) => Resp;
    stop?: (id: string) => Resp;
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
      if (name === "stop_job" && h.stop) return h.stop(String(args.job_id ?? ""));
      if (name === "call_runtime_tool" && args.tool === "list_jobs") {
        return h.list ? h.list((args.arguments as Obj) ?? {}) : txt("No jobs.\n");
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
      return txt(ids.map((id) => obs(id, state)).join("\n"));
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
it("keeps jobs unsettled when observe_jobs fails and supplements truncated stop discovery with running jobs", async () => {
  const failStop = () => Promise.reject(new Error("stop"));
  const missing = makeMock({ stop: failStop }, new Set(["stop_job", "call_runtime_tool"]));
  adoptOwned(missing.tracker, ["wc_job_no_obs"]);
  const m = missing.tracker;
  expect((await m.reconcilePendingWork()).detail).toContain("observe_jobs is unavailable");
  expect(missing.calls).not.toContain("stop_job");
  expect((await m.stopJobs()).detail).toContain("observe_jobs is unavailable");

  for (const [label, resp] of [
    ["queued", txt("wc_job_q | queued | s\n")],
    ["filtered", json({ status_filter: "running", jobs: [] })],
  ] as const) {
    const seen: Obj[] = [];
    const { tracker } = makeMock({
      stop: failStop,
      observe: () => Promise.reject(markTransientControlTransportError(new Error("503"))),
      list: (a) => (seen.push(a), a.status === "running" ? txt("No jobs.\n") : resp),
    });
    adoptOwned(tracker, ["wc_job_q"]);
    expect((await tracker.stopJobs()).confirmed, label).toBe(false);
    expect(seen.every((a) => a.status === undefined)).toBe(true);
  }
  let obsMode: "503" | "malformed" | "done" = "503";
  const trans = makeMock({
    observe: () => {
      if (obsMode === "503") throw markTransientControlTransportError(new Error("503"));
      return txt(
        obsMode === "malformed" ? "completed; exit_code: 0\n" : obs("wc_job_t1", "completed"),
      );
    },
  });
  adoptOwned(trans.tracker, ["wc_job_t1"]);
  expect(await recOk(trans.tracker)).toBe(false);
  expect(trans.tracker.exportPendingState().contradictedJobIds).toBeUndefined();
  obsMode = "malformed";
  expect(await recOk(trans.tracker)).toBe(false);
  expect(trans.tracker.exportPendingState().contradictedJobIds).toEqual(["wc_job_t1"]);
  obsMode = "done";
  expect(await trans.tracker.reconcilePendingWork()).toEqual(ok("wc_job_t1"));
  // Truncated terminal-only page hides a running job: observe-only stays unfiltered,
  // while stopJobs supplements with status="running", stops it, and keeps the lock on truncation.
  const queries: Obj[] = [];
  const stopped: string[] = [];
  let hiddenDone = false;
  const trunc = makeMock({
    list: (a) => {
      queries.push(a);
      const runJobs = hiddenDone ? [] : [job("wc_job_hidden", "running")];
      return a.status === "running"
        ? json({ status_filter: "running", jobs: runJobs })
        : json({ truncated: true, jobs: [job("wc_job_done", "completed")] });
    },
    stop: (id) => {
      stopped.push(id);
      hiddenDone ||= id === "wc_job_hidden";
      return txt(`stopped ${id}`);
    },
    observe: (ids) =>
      txt(ids.map((id) => obs(id, hiddenDone ? "completed" : "running")).join("\n")),
  });
  trunc.tracker.adoptPendingState({ activeJobIds: [], uncertainExecute: true });
  expect(await recOk(trunc.tracker)).toBe(false);
  expect(queries).toEqual([{ project: PROJECT, limit: 100 }]);
  const sr = await trunc.tracker.stopJobs();
  expect(sr).toMatchObject({ confirmed: false, stoppedJobIds: ["wc_job_hidden"] });
  expect(stopped).toEqual(["wc_job_hidden"]);
  expect(queries.map((q) => q.status)).toEqual([undefined, undefined, "running"]);
  expect(trunc.tracker.hasPendingStopWork()).toBe(true);
});
it("handles no-job-ID interrupted executes, cursors, filtered discovery, and clock-reset grace rebasing", async () => {
  const WEEK = 7 * 24 * 60 * 60 * 1_000;
  let now = 10_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
  const persisted = { activeJobIds: [], uncertainExecute: true };

  // Interrupted execute (no job ID) + mixed unverified ID: delayed queued discovery + straddling scan + probe gating.
  const pre = makeMock({}).tracker;
  const unv = ["ok", "running\njob_id: wc_job_unv", "completed\njob_id: wc_job_unv"];
  pre.ingestExecuteOutput({ content: unv.map((text) => ({ type: "text", text })) });
  expect((await pre.acquireWriteSlot("execute", 1_000)).ok).toBe(true);
  const { inFlightExecutes: _e, inFlightMutations: _m, ...mixedSnap } = pre.exportPendingState();

  const ps = { phase: "empty", ok: false, probes: 0, bump: 0 };
  const seenObs: string[] = [];
  const post = makeMock({
    probe: () => ((ps.probes += 1), ps.ok ? { tools: [] } : { is_error: true }),
    list: (a) => {
      now += ps.bump;
      ps.bump = 0;
      const out =
        ps.phase !== "queued" || a.status === "running" ? "No jobs.\n" : "wc_job_q1 | queued | s\n";
      return txt(out);
    },
    observe: (ids) => (
      seenObs.push(...ids),
      txt(obs("wc_job_q1", ps.phase === "completed" ? "completed" : "queued"))
    ),
  }).tracker;
  post.adoptPendingState(mixedSnap);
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
  expect(seenObs).not.toContain("wc_job_unv");
  // Discovery rejection + clean project-filtered listing.
  const other = "agent:seattle:other-repo";
  const otherRow = job("wc_job_old", "completed", other);
  const bad: ReadonlyArray<readonly [string, Obj, ReadonlySet<string>?]> = [
    ["nextCursor", json({ jobs: [], nextCursor: "p2" })],
    ["plain-nextCursor", txt("nextCursor: p2\nNo jobs.\n")],
    ["json-status-filter", json({ status_filter: "running", jobs: [] })],
    ["json-wrong-proj", json({ filters: { project: other }, jobs: [otherRow] })],
    ["truncated", txt("truncated: true\nNo jobs.\n")],
    ["dup-conflict", txt("wc_job_d | queued | s\nwc_job_d | completed | s\n")],
    ["no-runtime-tool", txt("No jobs.\n"), new Set(["observe_jobs"])],
  ];
  for (const [label, resp, tools] of bad) {
    now = 20_000;
    const { tracker } = makeMock({ list: () => resp }, tools);
    tracker.adoptPendingState(persisted);
    now = 22_500;
    expect(await recOk(tracker), label).toBe(false);
  }
  now = 30_000;
  const cleanResp = json({ filters: { project: PROJECT }, jobs: [job("wc_job_old", "completed")] });
  const clean = makeMock({ list: () => cleanResp }).tracker;
  clean.adoptPendingState(persisted);
  expect(await recOk(clean)).toBe(false);
  now = 32_500;
  expect(await clean.reconcilePendingWork()).toEqual(ok());
  // Live monotonic preservation + JSON round-trip rebasing across 7-day uptime clock reset.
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
    if (kind === "execute") {
      now = WEEK + 1_999;
      expect((await src.acquireWriteSlot("execute", 1_000)).ok).toBe(true);
      await check(clone(src.exportPendingState()), [100, 2_099, 2_101], "overlap-json");
    }
  }
  const dl = WEEK + 2_000;
  const leg: Snap = {
    activeJobIds: [],
    uncertainExecute: true,
    uncertainExecuteDeadlineMs: dl,
    uncertainMutation: true,
    uncertainMutationDeadlineMs: dl,
  };
  await check(leg, [100, 2_099, 2_101], "legacy-raw");

  // Same-turn idle reconcile must not cache over subsequent adoption; mutation probe must check generation across await.
  now = 50_000;
  let syncDone = false;
  const syncMock = makeMock({
    observe: (ids) => txt(ids.map((id) => obs(id, syncDone ? "completed" : "queued")).join("\n")),
  });
  const idleR = syncMock.tracker.reconcilePendingWork();
  adoptOwned(syncMock.tracker, ["wc_job_sync"]);
  expect(syncMock.tracker.hasPendingStopWork()).toBe(true);
  const adoptedR = syncMock.tracker.reconcilePendingWork();
  expect([await idleR, await adoptedR]).toMatchObject([
    { attempted: false, confirmed: true },
    { confirmed: false },
  ]);
  expect(syncMock.calls).toEqual(["observe_jobs"]);
  syncDone = true;
  expect(await syncMock.tracker.reconcilePendingWork()).toEqual(ok("wc_job_sync"));

  now = 60_000;
  let probeCount = 0;
  const pGate = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
  let blockProbe = true;
  const mut = makeMock({
    probe: async () => {
      probeCount += 1;
      if (blockProbe) {
        blockProbe = false;
        pGate.in.resolve();
        await pGate.out.promise;
      }
      return { tools: [] };
    },
  }).tracker;
  mut.adoptPendingState({
    activeJobIds: [],
    uncertainExecute: false,
    uncertainMutation: true,
    uncertainMutationGraceRemainingMs: 1_000,
  });
  now = 61_500;
  const firstMut = mut.reconcilePendingWork();
  await pGate.in.promise;
  mut.adoptPendingState({
    activeJobIds: [],
    uncertainExecute: false,
    hasInFlightMutation: true,
  });
  now = 64_000;
  pGate.out.resolve();
  expect(await firstMut).toMatchObject({ confirmed: false });
  expect(mut.hasPendingStopWork()).toBe(true);
  expect(probeCount).toBe(1);
  expect(await mut.reconcilePendingWork()).toEqual(ok());
  expect(probeCount).toBe(2);

  // Job-control reactivation and late internal overlapping/concurrent runs must invalidate inFlightReconcile.
  now = 70_000;
  let obsCount = 0;
  let reactState: "completed" | "running" = "completed";
  const react = makeMock({
    observe: (ids) => {
      obsCount += 1;
      return txt(ids.map((id) => obs(id, reactState)).join("\n"));
    },
  }).tracker;
  adoptOwned(react, ["wc_job_react"]);
  let rSecond!: ReturnType<typeof react.reconcilePendingWork>;
  const rFirst = react.reconcilePendingWork().then((res) => {
    expect(res).toEqual(ok("wc_job_react"));
    reactState = "running";
    react.ingestJobControlOutput(
      txt(obs("wc_job_react", "running")),
      ["wc_job_react"],
      undefined,
      "observe_jobs",
    );
    expect(react.hasPendingStopWork()).toBe(true);
    rSecond = react.reconcilePendingWork();
    return res;
  });
  await rFirst;
  expect(await rSecond).toMatchObject({ confirmed: false });
  expect(obsCount).toBe(2);

  // Overlapping reconciliations & concurrent stopJobs returning out of order with active/malformed/failed discovery.
  const g1 = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
  const gP = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
  let callIdx = 0;
  let overlapCalls = 0;
  let blockOvProbe = true;
  const ov = makeMock({
    observe: async (ids) => {
      const idx = ++callIdx;
      overlapCalls += 1;
      if (idx === 1) {
        g1.in.resolve();
        await g1.out.promise;
        return txt(obs("wc_job_ov", "running"));
      }
      return txt(ids.map((id) => obs(id, idx === 2 ? "completed" : "running")).join("\n"));
    },
    probe: async () => {
      if (blockOvProbe) {
        blockOvProbe = false;
        gP.in.resolve();
        await gP.out.promise;
      }
      return { tools: [] };
    },
  }).tracker;
  adoptOwned(ov, ["wc_job_ov"]);
  const ov1 = ov.reconcilePendingWork();
  await g1.in.promise;
  ov.adoptPendingState({
    activeJobIds: ["wc_job_ov"],
    ownedJobIds: ["wc_job_ov"],
    uncertainExecute: false,
    uncertainMutation: true,
    uncertainMutationGraceRemainingMs: 1,
  });
  now = 70_100;
  const ov2 = ov.reconcilePendingWork();
  await gP.in.promise;
  g1.out.resolve(); // Older ov1 returns "running" while ov2 is mid-probe; must invalidate ov2 cache & fail confirmation.
  await ov1;
  const ov3 = ov.reconcilePendingWork();
  expect(ov3).not.toBe(ov2);
  gP.out.resolve();
  expect(await ov2).toMatchObject({ confirmed: false });
  expect(await ov3).toMatchObject({ confirmed: false });
  expect(overlapCalls).toBe(3);

  // Concurrent stopJobs returning late malformed/failed discovery after reconcile confirmed terminal state.
  let cStep = 0;
  const sg = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
  const conc = makeMock({
    stop: () => txt("stopped\n"),
    observe: async (ids) => {
      if (++cStep === 1) {
        sg.in.resolve();
        await sg.out.promise;
        return txt("malformed unparseable output");
      }
      return txt(ids.map((id) => obs(id, cStep === 2 ? "completed" : "running")).join("\n"));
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

  // Failed discovery in superseded run also invalidates newer cache.
  const dg = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
  let lStep = 0;
  const disc = makeMock({
    list: async () => {
      const step = ++lStep;
      if (step === 1) {
        dg.in.resolve();
        await dg.out.promise;
        return json({ status_filter: "running", jobs: [] });
      }
      return step === 2 ? txt("No jobs.\n") : json({ status_filter: "running", jobs: [] });
    },
  }).tracker;
  disc.adoptPendingState({ activeJobIds: [], uncertainExecute: true });
  const d1 = disc.reconcilePendingWork();
  await dg.in.promise;
  disc.adoptPendingState({ activeJobIds: [], uncertainExecute: true });
  now += 2_500;
  const d2 = disc.reconcilePendingWork();
  expect(await d2).toEqual(ok());
  dg.out.resolve();
  await d1;
  expect(disc.hasPendingStopWork()).toBe(true);
  expect(await disc.reconcilePendingWork()).toMatchObject({ confirmed: false });
  expect(lStep).toBe(3);

  // Stale stop discovery must not clear newer uncertainty introduced while stopJobs awaits probe (without and with a known job).
  for (const withKnownJob of [false, true]) {
    let sList = 0;
    let blockSp = true;
    const sp = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
    const st = makeMock({
      stop: () => txt("stopped\n"),
      observe: (ids) => txt(ids.map((id) => obs(id, "completed")).join("\n")),
      list: () => {
        sList += 1;
        return sList === 1 ? txt("No jobs.\n") : json({ nextCursor: "c2", jobs: [] });
      },
      probe: async () => {
        if (blockSp) {
          blockSp = false;
          sp.in.resolve();
          await sp.out.promise;
        }
        return { tools: [] };
      },
    }).tracker;
    st.adoptPendingState({
      activeJobIds: withKnownJob ? ["wc_job_k"] : [],
      ownedJobIds: withKnownJob ? ["wc_job_k"] : undefined,
      uncertainExecute: true,
      uncertainExecuteDeadlineMs: 0,
      uncertainMutation: true,
      uncertainMutationGraceRemainingMs: 1,
    });
    now += 100;
    const stopRun = st.stopJobs();
    await sp.in.promise;
    expect((await st.reconcilePendingWork()).confirmed).toBe(false);
    sp.out.resolve();
    expect((await stopRun).confirmed).toBe(false);
    expect(st.hasPendingStopWork()).toBe(true);
    expect((await st.reconcilePendingWork()).attempted).toBe(true);
    expect(sList).toBe(3);
  }
});

it("ignores stale active observations from a reconcilePendingWork superseded by stopJobs", async () => {
  const reconcileObserveStarted = Promise.withResolvers<void>();
  const releaseReconcileObserve = Promise.withResolvers<void>();
  let observeCall = 0;
  let stopped = false;
  const { tracker } = makeMock({
    stop: () => {
      stopped = true;
      return txt("stop_effect: requested\n");
    },
    observe: async (ids) => {
      observeCall += 1;
      if (observeCall === 1) {
        reconcileObserveStarted.resolve();
        await releaseReconcileObserve.promise;
        return txt(ids.map((id) => obs(id, "running")).join("\n"));
      }
      return txt(ids.map((id) => obs(id, stopped ? "completed" : "running")).join("\n"));
    },
  });
  adoptOwned(tracker, ["wc_job_sup_1"]);

  const reconcilePromise = tracker.reconcilePendingWork();
  await reconcileObserveStarted.promise;
  const stopPromise = tracker.stopJobs();
  expect((await stopPromise).confirmed).toBe(true);
  expect(tracker.hasPendingStopWork()).toBe(false);

  // Delayed active observation from the superseded reconcile must not re-activate the job.
  releaseReconcileObserve.resolve();
  const reconcileResult = await reconcilePromise;
  expect(reconcileResult.confirmed).toBe(false);
  expect(tracker.hasPendingStopWork()).toBe(false);

  // Superseded reconcile awaiting uncertain-mutation probe must not clear uncertainty after stopJobs starts.
  let now = 50_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
  const probeStarted = Promise.withResolvers<void>();
  const releaseProbe = Promise.withResolvers<void>();
  let probeCall = 0;
  const mutMock = makeMock({
    probe: async () => {
      probeCall += 1;
      if (probeCall === 1) {
        probeStarted.resolve();
        await releaseProbe.promise;
        return { tools: [] };
      }
      return { is_error: true };
    },
  });
  mutMock.tracker.adoptPendingState({
    activeJobIds: [],
    uncertainExecute: false,
    uncertainMutation: true,
    uncertainMutationGraceRemainingMs: 100,
  });
  now += 200;
  const recMut = mutMock.tracker.reconcilePendingWork();
  await probeStarted.promise;
  const stopMut = mutMock.tracker.stopJobs();
  expect((await stopMut).confirmed).toBe(false);
  releaseProbe.resolve();
  expect((await recMut).confirmed).toBe(false);
  expect(mutMock.tracker.exportPendingState().uncertainMutation).toBe(true);
});
