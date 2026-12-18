import { expect, it, vi } from "vite-plus/test";
import type { RemoteBinding } from "./RemoteBinding.ts";
import { createRemoteJobTracker, markTransientControlTransportError } from "./RemoteJobBridge.ts";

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
const IDLE_OK = { attempted: false, confirmed: true, stoppedJobIds: [] };
const settled = (...stoppedJobIds: Array<string>) => ({
  attempted: true,
  confirmed: true,
  stoppedJobIds,
});
const txt = (text: string): Obj => ({ content: [{ type: "text", text }] });
const json = (v: unknown) => txt(JSON.stringify(v));
const obs = (id: string, st: "queued" | "running" | "completed") =>
  `${st === "completed" ? "completed; exit_code: 0" : st}\njob_id: ${id}\ncommand_execution_state: ${st}\n`;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
type Obj = Record<string, unknown>;
type Resp = Promise<Obj> | Obj;
type Handlers = {
  list?: (a: Obj) => Resp;
  observe?: (ids: Array<string>) => Resp;
  stop?: (id: string) => Resp;
  probe?: () => Obj;
};

const makeMock = (
  h: Handlers,
  opts?: { binding?: RemoteBinding; tools?: ReadonlySet<string> | undefined; graceMs?: number },
) => {
  const calls: Array<string> = [];
  const tracker = createRemoteJobTracker({
    binding: opts?.binding ?? WRITE,
    rawToolNames: opts?.tools ?? ALL_TOOLS,
    sendControl: async (method, raw) => {
      const rec = (raw ?? {}) as Obj;
      const name = typeof rec.name === "string" ? rec.name : method;
      const args = (rec.arguments ?? {}) as Obj;
      calls.push(name);
      if (method === "tools/list" && h.probe) return h.probe();
      if (name === "observe_jobs" && h.observe) {
        return h.observe(((args.items as Array<{ job_id: string }>) ?? []).map((i) => i.job_id));
      }
      if (name === "stop_job" && h.stop) return h.stop(String(args.job_id ?? ""));
      if (name === "call_runtime_tool" && args.tool === "list_jobs" && h.list) {
        return h.list((args.arguments as Obj) ?? {});
      }
      throw new Error(`Unexpected call: ${name}`);
    },
    redactIrreversible: (t) => t,
    stopTimeoutMs: 1_000,
    executeRecoveryGraceMs: opts?.graceMs,
    mutationRecoveryGraceMs: opts?.graceMs,
  });
  return { tracker, calls };
};

type Tracker = ReturnType<typeof makeMock>["tracker"];
const adoptOwned = (t: Tracker, ids: ReadonlyArray<string>, uncertainExecute = false) =>
  t.adoptPendingState({ activeJobIds: ids, ownedJobIds: ids, uncertainExecute });
const recOk = async (t: Tracker) => (await t.reconcilePendingWork()).confirmed;
const failSlot = async (t: Tracker, kind: "execute" | "mutation") => {
  const slot = await t.acquireWriteSlot(kind, 1_000);
  if (!slot.ok) throw new Error(kind);
  if (kind === "execute") t.endExecute(slot.seq, true);
  else t.endMutation(slot.seq, true);
};

it("reconcilePendingWork is observe-only, coalesces calls, handles mid-flight adoption, and settles on terminal observe_jobs", async () => {
  let now = 40_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
  let state: "queued" | "running" | "completed" = "queued";
  let gate: { in: PromiseWithResolvers<void>; out: PromiseWithResolvers<void> } | null = null;
  const { tracker, calls } = makeMock(
    {
      probe: () => ({ tools: [] }),
      list: () => txt("No jobs.\n"),
      observe: async (ids) => {
        if (gate) {
          gate.in.resolve();
          await gate.out.promise;
        }
        return txt(ids.map((id) => obs(id, state)).join("\n"));
      },
    },
    { graceMs: 2_000 },
  );
  adoptOwned(tracker, ["wc_job_a1"]);
  expect((await tracker.reconcilePendingWork()).detail).toContain("wc_job_a1");

  state = "running";
  gate = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
  const before = calls.length;
  const [p1, p2] = [tracker.reconcilePendingWork(), tracker.reconcilePendingWork()];
  await gate.in.promise;
  gate.out.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toEqual(r2);
  expect(r1.confirmed).toBe(false);
  expect(calls.length - before).toBe(1);

  // Mid-flight adoption during a completing reconcile keeps newly adopted work pending.
  state = "completed";
  gate = { in: Promise.withResolvers<void>(), out: Promise.withResolvers<void>() };
  const midPass = tracker.reconcilePendingWork();
  await gate.in.promise;
  adoptOwned(tracker, ["wc_job_a2"], true);
  gate.out.resolve();
  gate = null;
  const midRes = await midPass;
  expect(midRes.confirmed).toBe(false);
  expect(midRes.stoppedJobIds).toEqual(["wc_job_a1"]);

  now = 42_500;
  expect(await tracker.reconcilePendingWork()).toEqual(settled("wc_job_a2"));
  expect(calls).not.toContain("stop_job");
  expect(await tracker.reconcilePendingWork()).toEqual(IDLE_OK);

  const ro = makeMock(
    { list: () => txt("No jobs.\n") },
    { binding: { ...WRITE, access: "read-only" } },
  );
  ro.tracker.adoptPendingState({ activeJobIds: ["wc_job_ro"], uncertainExecute: true });
  expect(await ro.tracker.reconcilePendingWork()).toEqual(IDLE_OK);
  expect(ro.calls).toEqual([]);
});

it("keeps jobs unsettled when observe_jobs fails and supplements truncated stop discovery with running jobs", async () => {
  const missing = makeMock(
    { stop: () => Promise.reject(new Error("stop")), list: () => txt("No jobs.\n") },
    { tools: new Set(["stop_job", "call_runtime_tool"]) },
  );
  adoptOwned(missing.tracker, ["wc_job_no_obs"]);
  expect((await missing.tracker.reconcilePendingWork()).detail).toContain(
    "observe_jobs is unavailable",
  );
  expect(missing.calls).not.toContain("stop_job");
  expect((await missing.tracker.stopJobs()).detail).toContain("observe_jobs is unavailable");

  for (const mode of ["queued", "filtered"] as const) {
    const seen: Array<Obj> = [];
    const { tracker } = makeMock({
      stop: () => Promise.reject(new Error("stop")),
      observe: () => Promise.reject(markTransientControlTransportError(new Error("503"))),
      list: (a) => {
        seen.push(a);
        return mode === "filtered"
          ? json({ status_filter: "running", jobs: [] })
          : txt(a.status === "running" ? "No jobs.\n" : "wc_job_q | queued | sleep 30\n");
      },
    });
    adoptOwned(tracker, ["wc_job_q"]);
    expect((await tracker.stopJobs()).confirmed, mode).toBe(false);
    expect(
      seen.every((a) => a.status === undefined),
      mode,
    ).toBe(true);
  }

  let obsMode: "503" | "timeout" | "malformed" | "done" = "503";
  const trans = makeMock({
    list: () => txt("No jobs.\n"),
    observe: () => {
      if (obsMode === "503") throw markTransientControlTransportError(new Error("503"));
      if (obsMode === "timeout") return json({ ok: false, error: "wait timed out" });
      return obsMode === "malformed"
        ? txt("completed; exit_code: 0\n")
        : txt(obs("wc_job_t1", "completed"));
    },
  });
  adoptOwned(trans.tracker, ["wc_job_t1"]);
  for (const [m, c] of [
    ["503", undefined],
    ["timeout", undefined],
    ["malformed", ["wc_job_t1"]],
  ] as const) {
    obsMode = m;
    expect(await recOk(trans.tracker), m).toBe(false);
    expect(trans.tracker.exportPendingState().contradictedJobIds, m).toEqual(c);
  }
  obsMode = "done";
  expect(await trans.tracker.reconcilePendingWork()).toEqual(settled("wc_job_t1"));

  // Truncated terminal-only page hides a running job: observe-only stays unfiltered,
  // while stopJobs supplements with status="running", stops it, and keeps the lock on truncation.
  const queries: Array<Obj> = [];
  const stopped: Array<string> = [];
  let hiddenDone = false;
  const trunc = makeMock({
    list: (a) => {
      queries.push(a);
      if (a.status === "running") {
        const jobs = hiddenDone
          ? []
          : [{ job_id: "wc_job_hidden", status: "running", project: PROJECT }];
        return json({ status_filter: "running", jobs });
      }
      return json({
        truncated: true,
        jobs: [{ job_id: "wc_job_done", status: "completed", project: PROJECT }],
      });
    },
    stop: (id) => (
      (stopped.push(id), (hiddenDone ||= id === "wc_job_hidden")),
      txt(`stopped ${id}`)
    ),
    observe: (ids) =>
      txt(ids.map((id) => obs(id, hiddenDone ? "completed" : "running")).join("\n")),
  });
  trunc.tracker.adoptPendingState({ activeJobIds: [], uncertainExecute: true });
  expect(await recOk(trunc.tracker)).toBe(false);
  expect(queries).toEqual([{ project: PROJECT }]);
  expect(stopped).toEqual([]);
  const stopRes = await trunc.tracker.stopJobs();
  expect(stopRes.confirmed).toBe(false);
  expect(stopRes.stoppedJobIds).toEqual(["wc_job_hidden"]);
  expect(stopped).toEqual(["wc_job_hidden"]);
  expect(queries).toEqual([
    { project: PROJECT },
    { project: PROJECT },
    { project: PROJECT, status: "running" },
  ]);
  expect(trunc.tracker.hasPendingStopWork()).toBe(true);
});

it("handles no-job-ID interrupted executes, cursors, filtered discovery, and clock-reset grace rebasing", async () => {
  const WEEK = 7 * 24 * 60 * 60 * 1_000;
  let now = 10_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => now);

  const makeRunner = (jobId = "wc_job_u", graceMs = 2_000) => {
    const s = {
      phase: "empty" as "empty" | "queued" | "completed",
      ok: true,
      probes: 0,
      bump: 0,
      listArgs: [] as Array<Obj>,
      obsIds: [] as Array<string>,
    };
    const { tracker } = makeMock(
      {
        probe: () => ((s.probes += 1), s.ok ? { tools: [] } : { is_error: true }),
        list: (a) => {
          now += s.bump;
          s.bump = 0;
          s.listArgs.push(a);
          return s.phase !== "queued" || a.status === "running"
            ? txt("No jobs.\n")
            : txt(`${jobId} | queued | sleep 30\n`);
        },
        observe: (ids) => (
          s.obsIds.push(...ids),
          txt(obs(jobId, s.phase === "completed" ? "completed" : "queued"))
        ),
      },
      { graceMs },
    );
    return { tracker, s };
  };

  // Delayed queued registration + scan straddling grace deadline + probe gating.
  const pre = makeRunner().tracker;
  expect((await pre.acquireWriteSlot("execute", 1_000)).ok).toBe(true);
  const exp = pre.exportPendingState();
  expect(exp.activeJobIds).toEqual([]);
  expect(exp.uncertainExecuteDeadlineMs).toBeUndefined();
  const persisted = { activeJobIds: exp.activeJobIds, uncertainExecute: true };

  const { tracker: post, s: ps } = makeRunner("wc_job_q1");
  ps.ok = false;
  post.adoptPendingState(persisted);
  expect(await recOk(post)).toBe(false);
  expect(ps.listArgs).toEqual([{ project: PROJECT }]);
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
  expect(await post.reconcilePendingWork()).toEqual(settled());

  // Mixed unrelated unverified job ID + in-flight execute preserves grace and skips unverified observe.
  const mixedPre = makeRunner().tracker;
  mixedPre.ingestExecuteOutput({
    content: [
      { type: "text", text: "ok" },
      { type: "text", text: "running\njob_id: wc_job_unv" },
      { type: "text", text: "completed\njob_id: wc_job_unv" },
    ],
  });
  expect((await mixedPre.acquireWriteSlot("execute", 1_000)).ok).toBe(true);
  const {
    inFlightExecutes: _e,
    inFlightMutations: _m,
    ...mixedSnap
  } = mixedPre.exportPendingState();
  now = 100_000;
  const { tracker: mixedPost, s: ms } = makeRunner("wc_job_mq", 60_000);
  mixedPost.adoptPendingState(mixedSnap);
  expect(await recOk(mixedPost)).toBe(false);
  expect(ms.probes).toBe(0);
  now = 115_000;
  ms.phase = "queued";
  expect(await recOk(mixedPost)).toBe(false);
  now = 130_000;
  ms.phase = "completed";
  expect(await recOk(mixedPost)).toBe(false);
  now = 160_500;
  expect(await mixedPost.reconcilePendingWork()).toEqual(settled());
  expect(ms.obsIds).not.toContain("wc_job_unv");

  // Discovery rejection matrix + clean discovery with matching project filter.
  const other = "agent:seattle:other-repo";
  const doneRow = (project: string) => ({ job_id: "wc_job_old", status: "completed", project });
  const badLists: ReadonlyArray<readonly [string, Obj, ReadonlySet<string>?]> = [
    ["nextCursor", json({ jobs: [], nextCursor: "p2" })],
    ["nested-nextCursor", json({ output: { jobs: [], nextCursor: "p2" } })],
    ["non-str-nextCursor", json({ jobs: [], nextCursor: 2 })],
    ["plain-nextCursor", txt("nextCursor: p2\nNo jobs.\n")],
    ["plain-running", txt("status: running\nNo jobs.\n")],
    ["plain-wrong-proj", txt(`project: ${other}\nNo jobs.\n`)],
    ["json-status-filter", json({ status_filter: "running", jobs: [] })],
    ["json-filter-obj", json({ filter: { status: "running" }, jobs: [] })],
    ["json-wrong-filter-proj", json({ filters: { project: other }, jobs: [] })],
    ["json-wrong-row-proj", json({ jobs: [doneRow(other)] })],
    ["truncated", txt("truncated: true\nNo jobs.\n")],
    ["dup-conflict", txt("wc_job_d | queued | s\nwc_job_d | completed | s\n")],
    ["no-runtime-tool", txt("No jobs.\n"), new Set(["observe_jobs"])],
  ];
  for (const [label, resp, tools] of badLists) {
    now = 20_000;
    const { tracker } = makeMock(
      {
        probe: () => ({ tools: [] }),
        list: (a) =>
          a.cursor === "p2" ? json({ jobs: [{ job_id: "wc_job_p2", status: "queued" }] }) : resp,
      },
      { tools, graceMs: 2_000 },
    );
    tracker.adoptPendingState(persisted);
    now = 22_500;
    expect(await recOk(tracker), label).toBe(false);
  }
  now = 30_000;
  const clean = makeMock(
    {
      probe: () => ({ tools: [] }),
      list: () => json({ filters: { project: PROJECT }, jobs: [doneRow(PROJECT)] }),
    },
    { graceMs: 2_000 },
  ).tracker;
  clean.adoptPendingState(persisted);
  expect(await recOk(clean)).toBe(false);
  now = 32_500;
  expect(await clean.reconcilePendingWork()).toEqual(settled());

  // Live monotonic preservation vs JSON round-trip rebasing across 7-day uptime clock reset.
  for (const kind of ["execute", "mutation"] as const) {
    now = WEEK;
    const { tracker: src, s: ss } = makeRunner();
    ss.ok = false;
    await failSlot(src, kind);
    const liveSnap = src.exportPendingState();
    now = WEEK + 1_500;
    const { tracker: liveDst } = makeRunner();
    liveDst.adoptPendingState(liveSnap);
    const persistedSnap = clone(src.exportPendingState());
    now = WEEK + 1_999;
    expect(await recOk(liveDst), `live-${kind}`).toBe(false);
    now = WEEK + 2_001;
    expect(await liveDst.reconcilePendingWork(), `live-${kind}`).toEqual(settled());

    now = 100;
    const { tracker: jsonDst, s: js } = makeRunner();
    js.ok = false;
    jsonDst.adoptPendingState(persistedSnap);
    now = 599;
    expect(await recOk(jsonDst), `json-${kind}-before`).toBe(false);
    now = 601;
    expect(await recOk(jsonDst), `json-${kind}-probe`).toBe(false);
    js.ok = true;
    expect(await jsonDst.reconcilePendingWork(), `json-${kind}-ok`).toEqual(settled());

    if (kind === "execute") {
      now = WEEK + 5_000;
      const expSnap = clone(src.exportPendingState());
      now = 0;
      const { tracker: expDst, s: es } = makeRunner();
      es.ok = false;
      expDst.adoptPendingState(expSnap);
      expect(await recOk(expDst)).toBe(false);
      es.ok = true;
      expect(await expDst.reconcilePendingWork()).toEqual(settled());
    }
  }

  // Overlapping execute dispatches and legacy raw deadlines both rebase safely on clock reset.
  now = WEEK;
  const { tracker: ov } = makeRunner();
  await failSlot(ov, "execute");
  now = WEEK + 1_999;
  expect((await ov.acquireWriteSlot("execute", 1_000)).ok).toBe(true);
  const { inFlightExecutes: _oe, inFlightMutations: _om, ...ovDrop } = ov.exportPendingState();
  const legacyRaw = {
    activeJobIds: [],
    uncertainExecute: true,
    uncertainExecuteDeadlineMs: WEEK + 2_000,
    uncertainMutation: true,
    uncertainMutationDeadlineMs: WEEK + 2_000,
  };
  for (const [label, snap] of [
    ["dropped-promises", ovDrop],
    ["json-roundtrip", clone(ov.exportPendingState())],
    ["legacy-raw", legacyRaw],
  ] as const) {
    now = 100;
    const { tracker: dst } = makeRunner();
    dst.adoptPendingState(snap);
    now = 2_099;
    expect(await recOk(dst), label).toBe(false);
    now = 2_101;
    expect(await dst.reconcilePendingWork(), label).toEqual(settled());
  }
});
