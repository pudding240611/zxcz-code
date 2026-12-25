// @effect-diagnostics nodeBuiltinImport:off -- Inject read failures even when running as root.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect, it as test, vi } from "vite-plus/test";

import { makeIsServerInternalPath, remoteWorkspaceStateFile } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { RemoteRoutes, type RemoteBinding } from "./RemoteBinding.ts";
import {
  createRemoteRoutesPersistenceWriter,
  makeFileBackedRemoteRoutesOptions,
  makeFileBackedRemoteRoutesPersistence,
  RemoteWorkspaceStateCorruptError,
  type PersistedUnsettledRemoteWorkspace,
} from "./RemotePersistence.ts";
import { connectWorkspace, type ConnectWorkspaceOptions } from "./RemotePolicy.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const PROJECT_A = ProjectId.make("proj-remote-persist-a");
const PROJECT_B = ProjectId.make("proj-remote-persist-b");
const BINDING_A: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:persist-repo-a",
  runnerId: "seattle",
  access: "write",
};
const BINDING_B: RemoteBinding = { ...BINDING_A, remoteProject: "agent:seattle:persist-repo-b" };
const THREAD_A = ThreadId.make("thread-persist-a");
const THREAD_B = ThreadId.make("thread-persist-b");
const RUN_A = RunId.make("run-persist-a");
const RUN_B = RunId.make("run-persist-b");

const MOCK_TOOLS = [
  ["list_project_files", "project,path"],
  ["write_project_file", "project,path,content"],
  ["run_shell", "project,command"],
  ["observe_jobs", "items"],
  ["stop_job", "project,job_id,confirm"],
  ["list_jobs", "project,status,limit"],
  ["fence_execution_requests", "project,items"],
].map(([name, props]) => ({
  name,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(
      props!.split(",").map((p) => [
        p,
        {
          type:
            p === "items"
              ? "array"
              : p === "limit"
                ? "integer"
                : p === "confirm"
                  ? "boolean"
                  : "string",
        },
      ]),
    ),
  },
}));

const runP = <A>(fn: () => Promise<A>) => Effect.promise(fn);
const makeGate = () => Promise.withResolvers<void>();

const setupFixture = Effect.fn("RemotePersistenceTest.setupFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-remote-persist-" }),
  );
  const config = yield* Effect.service(ServerConfig.ServerConfig).pipe(
    Effect.provide(
      ServerConfig.layerTest(baseDir, { prefix: "remote-persist-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
  const placeholderA = path.join(baseDir, ".zxcz-remote", PROJECT_A);
  yield* fs.makeDirectory(config.stateDir, { recursive: true });
  yield* fs.makeDirectory(config.secretsDir, { recursive: true });
  yield* fs.makeDirectory(placeholderA, { recursive: true });
  yield* fs.chmod(placeholderA, 0o555);
  const tokenPath = path.join(config.secretsDir, `workspace-${PROJECT_A}.token`);
  yield* fs.writeFileString(tokenPath, "tok\n");
  yield* fs.chmod(tokenPath, 0o600);
  return {
    baseDir,
    stateDir: config.stateDir,
    secretsDir: config.secretsDir,
    stateFile: path.join(config.stateDir, remoteWorkspaceStateFile),
    configLayer: ServerConfig.layer(config).pipe(Layer.provideMerge(NodeServices.layer)),
    placeholderA,
    placeholderB: path.join(baseDir, ".zxcz-remote", PROJECT_B),
  };
});

function makeMockRunner(jobId: string) {
  const rpc = (id: unknown, result: unknown, headers?: Record<string, string>) =>
    Response.json({ jsonrpc: "2.0", id, result }, headers ? { headers } : undefined);
  const text = (id: unknown, body: string) => rpc(id, { content: [{ type: "text", text: body }] });
  const calls: Array<string> = [];
  const state = {
    calls,
    jobState: "running" as "running" | "stopped" | "completed",
    stopTransitionsToStopped: false,
    stopMode: "ok" as "ok" | "http_503" | "mcp_error",
    observeMode: "normal" as "normal" | "transient_error" | "unavailable",
    listMode: "normal" as "normal" | "empty" | "running_only_empty",
    failExecute: false,
    failWrite: false,
    corruptObserve: false,
    onToolCall: undefined as ((name: string) => void | Promise<void>) | undefined,
  };
  const transport = (async (_input: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (req.method === "initialize")
      return rpc(
        req.id,
        {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: {},
            experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 10 } },
          },
        },
        { "mcp-session-id": "sess-1" },
      );
    if (req.method === "notifications/initialized") return new Response(null, { status: 204 });
    if (req.method === "tools/list") {
      return rpc(req.id, {
        tools:
          state.observeMode === "unavailable"
            ? MOCK_TOOLS.filter((t) => t.name !== "observe_jobs")
            : MOCK_TOOLS,
      });
    }
    const name = req.params?.name;
    const args = req.params?.arguments ?? {};
    if (typeof name === "string") {
      calls.push(name);
      await state.onToolCall?.(name);
    }
    const sc = (
      output: Record<string, unknown>,
      success = true,
      error: string | null = null,
      body = "ok",
    ) =>
      rpc(req.id, {
        structuredContent: { success, output, error },
        content: [{ type: "text", text: body }],
      });
    if (name === "list_project_files")
      return sc({ files: ["README.md"] }, true, null, "README.md\n");
    if (name === "write_project_file")
      return state.failWrite ? new Response("Unavailable", { status: 503 }) : sc({ ok: true });
    if (name === "run_shell")
      return state.failExecute
        ? new Response("Unavailable", { status: 503 })
        : args.command === "echo done"
          ? sc({
              execution_state: "completed",
              lifecycle: "completed",
              terminal: true,
              server_recovery_state: "none",
              exit_code: 0,
              current_admission_seq: 11,
            })
          : sc({
              promoted_to_job: true,
              job_id: jobId,
              lifecycle: "running",
              terminal: false,
              server_recovery_state: "none",
              current_admission_seq: 11,
            });
    if (name === "stop_job") {
      if (state.stopMode === "http_503") return new Response("Unavailable", { status: 503 });
      if (state.stopMode === "mcp_error") {
        return rpc(req.id, {
          isError: true,
          structuredContent: { success: false, output: {}, error: "stop failed" },
          content: [{ type: "text", text: "error: stop failed" }],
        });
      }
      const id = String(args.job_id ?? "");
      if (state.stopTransitionsToStopped && id === jobId) state.jobState = "stopped";
      return sc({
        job_id: id,
        project: String(args.project ?? ""),
        status_before: "running",
        status_after: state.jobState,
        terminal: state.jobState !== "running",
        server_recovery_state: "none",
        stop_effect: "requested",
      });
    }
    if (name === "observe_jobs") {
      if (state.corruptObserve) return text(req.id, "unparseable-observe-output");
      if (state.observeMode === "transient_error") {
        return sc({ error_kind: "runner_unavailable" }, false, "wait timed out", "wait timed out");
      }
      const id = (args.items as Array<{ job_id?: string }> | undefined)?.[0]?.job_id ?? jobId;
      return sc({
        items: [
          {
            index: 0,
            job_id: id,
            success: true,
            output: {
              job_id: id,
              lifecycle: state.jobState,
              terminal: state.jobState !== "running",
              server_recovery_state: "none",
            },
          },
        ],
      });
    }
    if (name === "list_jobs") {
      if (state.listMode === "empty")
        return sc({ jobs: [], count: 0, matched_count: 0, truncated: false });
      if (state.listMode === "running_only_empty") {
        return sc({ jobs: [], count: 0, matched_count: 10, truncated: true });
      }
      return state.jobState === "running"
        ? sc({
            jobs: [
              {
                job_id: jobId,
                project: String(args.project ?? ""),
                lifecycle: "running",
                terminal: false,
                server_recovery_state: "none",
              },
            ],
            count: 1,
            matched_count: 1,
            truncated: false,
          })
        : sc({ jobs: [], count: 0, matched_count: 0, truncated: false });
    }
    if (name === "fence_execution_requests") {
      const items = ((args.items as Array<{ client_request_id: string }>) ?? []).map((entry) => ({
        client_request_id: entry.client_request_id,
        status: state.listMode === "empty" ? "evicted_unknown" : "fenced_not_admitted",
      }));
      return sc({
        project: String(args.project ?? ""),
        current_admission_seq: 12,
        min_retained_seq: 0,
        items,
      });
    }
    return Response.json({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "bad" } });
  }) as typeof fetch;
  return Object.assign(state, { transport });
}

const connect = (
  binding: RemoteBinding,
  runner: ReturnType<typeof makeMockRunner>,
  opts?: ConnectWorkspaceOptions,
) => runP(() => connectWorkspace(binding, "tok", runner.transport, opts));

const callTool = (
  proxy: Awaited<ReturnType<typeof connectWorkspace>>,
  name: string,
  args: Record<string, unknown>,
) => proxy.handle({ method: "tools/call", params: { name, arguments: args } });

const expectCorrupt = async (fn: () => Promise<unknown>, reason: string, label: string) => {
  const caught = await fn().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught, label).toBeInstanceOf(RemoteWorkspaceStateCorruptError);
  expect((caught as RemoteWorkspaceStateCorruptError).reason, label).toBe(reason);
};

const unsettled = {
  threadId: THREAD_A,
  binding: BINDING_A,
  activeJobIds: [],
  uncertainExecute: true,
  unconfirmedStop: false,
};

test("retries the dirty snapshot after backoff without another state change", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate"] });
  try {
    const save = vi.fn().mockRejectedValueOnce(new Error("disk full")).mockResolvedValue(undefined);
    const writer = createRemoteRoutesPersistenceWriter({ load: async () => [], save }, vi.fn());
    writer.enqueue([unsettled]);
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(1);
    await vi.runOnlyPendingTimersAsync();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith([unsettled]);
    expect(vi.getTimerCount()).toBe(0);

    save.mockRejectedValueOnce(new Error("disk full"));
    writer.enqueue([], THREAD_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(3);
    await writer.flush();
    expect(save).toHaveBeenCalledTimes(4);
    expect(save).toHaveBeenLastCalledWith([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

effectIt.layer(NodeServices.layer)("RemotePersistence", (it) => {
  it.effect(
    "removes a released route when its last pending work settles without another route call",
    () =>
      Effect.gen(function* () {
        const base = makeFileBackedRemoteRoutesPersistence(yield* setupFixture());
        const routes = new RemoteRoutes({ persistence: base });
        yield* runP(() => routes.loadPersistedState());
        let pending = true;
        const listeners = new Set<() => void>();
        const release = routes.bind(THREAD_A, BINDING_A, {
          handle: async () => undefined,
          close: () => {},
          hasPendingStopWork: () => pending,
          onStateChange: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        });
        release();
        pending = false;
        for (const listener of listeners) listener();
        yield* runP(() => routes.flushPersistence());
        expect(yield* runP(base.load)).toEqual([]);
        expect(routes.hasConfirmedStop(THREAD_A)).toBe(true);
        expect(listeners.size).toBe(0);
      }),
  );

  it.effect.each([
    { action: "load", next: [{ ...unsettled, threadId: THREAD_B, binding: BINDING_B }] },
    { action: "replace", next: [{ ...unsettled, unconfirmedStop: true }] },
    { action: "remove", next: [] },
  ] as const)(
    "preserves state and retries a transient read failure during $action",
    ({ action, next }) =>
      Effect.gen(function* () {
        const base = makeFileBackedRemoteRoutesPersistence(yield* setupFixture());
        const failed = makeGate();
        const onError = vi.fn(() => failed.resolve());
        const writer = createRemoteRoutesPersistenceWriter(base, onError);
        if (action === "load") {
          yield* runP(() => base.save([unsettled]));
        } else {
          writer.enqueue([unsettled]);
          yield* runP(writer.flush);
        }

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          vi.mocked(NodeFSP.readFile).mockRejectedValueOnce(
            Object.assign(new Error(), { code: "EACCES" }),
          );
          writer.enqueue(next, action === "remove" ? THREAD_A : undefined);
          yield* runP(() => failed.promise);
          expect(onError).toHaveBeenCalledWith(
            action === "load" ? "load" : "save",
            expect.objectContaining({ reason: "read_failed" }),
          );
          expect(yield* runP(base.load)).toEqual([unsettled]);
          yield* runP(writer.flush);
          expect(yield* runP(base.load)).toEqual(action === "load" ? [unsettled, ...next] : next);
        } finally {
          writer.close();
          vi.useRealTimers();
        }
      }),
  );

  it.effect("stops writing after a previously valid file becomes corrupt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir, stateFile } = yield* setupFixture();
      const errors: unknown[] = [];
      const writer = createRemoteRoutesPersistenceWriter(
        makeFileBackedRemoteRoutesPersistence({ stateDir }),
        (_, error) => errors.push(error),
      );
      writer.enqueue([unsettled]);
      yield* runP(writer.flush);
      yield* fs.writeFileString(stateFile, "{broken");
      writer.enqueue([{ ...unsettled, unconfirmedStop: true }]);
      yield* runP(writer.flush);
      writer.enqueue([], THREAD_A);
      yield* runP(writer.flush);
      expect(errors).toEqual([expect.objectContaining({ reason: "invalid_schema" })]);
      expect(yield* fs.readFileString(stateFile)).toBe("{broken");
    }),
  );

  it.effect(
    "round-trips entries, replaces atomically, protects paths, and fails closed on corrupt files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, stateDir, stateFile, configLayer, placeholderA, placeholderB } =
          yield* setupFixture();
        const persistence = makeFileBackedRemoteRoutesPersistence({ stateDir });
        const listTmp = () =>
          fs.readDirectory(stateDir).pipe(Effect.map((f) => f.filter((n) => n.endsWith(".tmp"))));

        expect(yield* runP(() => persistence.load())).toEqual([]);
        const entryA: PersistedUnsettledRemoteWorkspace = {
          threadId: THREAD_A,
          binding: BINDING_A,
          projectId: PROJECT_A,
          cwd: placeholderA,
          ownerRunId: RUN_A,
          activeJobIds: ["wc_job_a1"],
          ownedJobIds: ["wc_job_a1"],
          confirmedProjectJobIds: ["wc_job_a1"],
          contradictedJobIds: ["wc_job_a2"],
          pendingExecutions: [{ clientRequestId: "zxcz_exec_1", sentAfterSeq: 7 }],
          uncertainExecute: true,
          hasInFlightExecute: true,
          uncertainExecuteGraceRemainingMs: 12_500,
          uncertainMutation: true,
          hasInFlightMutation: true,
          uncertainMutationGraceRemainingMs: 4_200,
          unconfirmedStop: true,
        };
        const entryB: PersistedUnsettledRemoteWorkspace = {
          threadId: THREAD_B,
          binding: BINDING_B,
          projectId: PROJECT_B,
          cwd: placeholderB,
          ownerRunId: RUN_B,
          activeJobIds: ["wc_job_b1"],
          uncertainExecute: false,
          unconfirmedStop: false,
        };

        yield* runP(() => persistence.save([entryA]));
        expect(yield* runP(() => persistence.load())).toEqual([entryA]);
        expect((yield* fs.lstat(stateFile)).mode & 0o777).toBe(0o600);
        expect(yield* listTmp()).toEqual([]);

        yield* runP(() => persistence.save([entryA, entryB]));
        expect(yield* runP(() => persistence.load())).toEqual([entryA, entryB]);
        expect(yield* listTmp()).toEqual([]);

        const symlinkPath = path.join(baseDir, "alias-state.json");
        yield* fs.symlink(stateFile, symlinkPath);
        const isInternal = yield* makeIsServerInternalPath.pipe(Effect.provide(configLayer));
        expect(yield* isInternal(stateFile)).toBe(true);
        expect(yield* isInternal(`${stateFile}.12345.1.tmp`)).toBe(true);
        expect(yield* isInternal(symlinkPath)).toBe(true);
        expect(yield* isInternal(path.join(stateDir, "unrelated.json"))).toBe(false);

        yield* runP(() => persistence.save([]));
        expect(yield* fs.exists(stateFile)).toBe(false);
        expect(yield* runP(() => persistence.load())).toEqual([]);

        const wrap = (...entries: ReadonlyArray<unknown>) =>
          JSON.stringify({ version: 1, entries });
        for (const [label, content, reason] of [
          ["malformed", "{corrupted-json", "invalid_schema"],
          ["version", JSON.stringify({ version: 2, entries: [] }), "invalid_schema"],
          [
            "read-only",
            wrap({ ...entryB, binding: { ...BINDING_B, access: "read-only" } }),
            "invalid_entry",
          ],
          [
            "runner",
            wrap({ ...entryB, binding: { ...BINDING_B, runnerId: "other" } }),
            "invalid_entry",
          ],
          ["job id", wrap({ ...entryB, activeJobIds: ["../bad-job"] }), "invalid_entry"],
          [
            "pending exec id",
            wrap({
              ...entryB,
              pendingExecutions: [{ clientRequestId: "bad id", sentAfterSeq: 1 }],
            }),
            "invalid_schema",
          ],
          [
            "pending exec seq",
            wrap({
              ...entryB,
              pendingExecutions: [{ clientRequestId: "zxcz_exec_1", sentAfterSeq: -1 }],
            }),
            "invalid_schema",
          ],
          [
            "dup pending exec id",
            wrap({
              ...entryB,
              pendingExecutions: [
                { clientRequestId: "zxcz_exec_dup", sentAfterSeq: 1 },
                { clientRequestId: "zxcz_exec_dup", sentAfterSeq: 2 },
              ],
            }),
            "invalid_entry",
          ],
          ["grace", wrap({ ...entryB, uncertainMutationGraceRemainingMs: -1 }), "invalid_entry"],
          ["cwd", wrap({ ...entryB, cwd: "/tmp/not-a-placeholder" }), "invalid_entry"],
          [
            "dup thread",
            wrap(entryB, { ...entryB, binding: BINDING_A, projectId: PROJECT_A, cwd: undefined }),
            "duplicate_entry",
          ],
        ] as const) {
          yield* fs.writeFileString(stateFile, content);
          yield* runP(() => expectCorrupt(() => persistence.load(), reason, label));
        }

        const external = path.join(baseDir, "external.json");
        yield* fs.writeFileString(external, wrap());
        yield* fs.remove(stateFile, { force: true });
        yield* fs.symlink(external, stateFile);
        yield* runP(() => expectCorrupt(() => persistence.load(), "invalid_file_type", "symlink"));
        yield* runP(() =>
          expectCorrupt(() => persistence.save([]), "invalid_file_type", "symlink"),
        );

        yield* fs.remove(stateFile, { force: true });
        yield* fs.makeDirectory(stateFile, { recursive: true });
        yield* runP(() => expect(persistence.save([entryA])).rejects.toThrow());
        expect(yield* listTmp()).toEqual([]);
      }),
  );

  it.effect("persists the last release when another writer binds during an empty save", () =>
    Effect.gen(function* () {
      const base = makeFileBackedRemoteRoutesPersistence(yield* setupFixture());
      const entered = makeGate();
      const release = makeGate();
      const writer = createRemoteRoutesPersistenceWriter({
        load: base.load,
        save: async (entries) => {
          if (entries.length === 0) {
            entered.resolve();
            await release.promise;
          }
          await base.save(entries);
        },
      });
      const a = unsettled;
      const b = { ...a, threadId: THREAD_B, binding: BINDING_B };
      writer.enqueue([a]);
      yield* runP(writer.flush);
      writer.enqueue([], THREAD_A);
      yield* runP(() => entered.promise);
      writer.enqueue([b]);
      release.resolve();
      yield* runP(writer.flush);
      expect(yield* runP(base.load)).toEqual([b]);
      writer.enqueue([], THREAD_B);
      yield* runP(writer.flush);
      expect(yield* runP(base.load)).toEqual([]);
    }),
  );

  it.effect("replaces a prior thread on rebind without resurrecting its old project", () =>
    Effect.gen(function* () {
      const base = makeFileBackedRemoteRoutesPersistence(yield* setupFixture());
      const prior = {
        threadId: THREAD_A,
        binding: BINDING_A,
        activeJobIds: ["wc_job_old"],
        uncertainExecute: false,
        unconfirmedStop: true,
      };
      yield* runP(() => base.save([prior]));
      const writer = createRemoteRoutesPersistenceWriter(base);
      const rebound = {
        ...prior,
        binding: BINDING_B,
        activeJobIds: ["wc_job_new"],
        unconfirmedStop: false,
      };
      writer.enqueue([rebound]);
      yield* runP(writer.flush);
      expect(yield* runP(base.load)).toEqual([rebound]);
      writer.enqueue([], THREAD_A);
      yield* runP(writer.flush);
      expect(yield* runP(base.load)).toEqual([]);
    }),
  );

  it.effect(
    "tracks unsettled lifecycle, preserves prior records across restart, and fails closed on corrupt files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, stateFile, placeholderA, placeholderB } = yield* setupFixture();
        const base = makeFileBackedRemoteRoutesPersistence({ stateDir });
        const snapshots: Array<ReadonlyArray<PersistedUnsettledRemoteWorkspace>> = [];
        const runnerA = makeMockRunner("wc_job_persist_a");
        const runnerB = makeMockRunner("wc_job_persist_b");
        const routes = new RemoteRoutes({
          persistence: {
            load: () => base.load(),
            save: async (entries) => {
              snapshots.push(entries.map((e) => ({ ...e })));
              await base.save(entries);
            },
          },
        });
        yield* runP(() => routes.loadPersistedState());
        const flush = (r = routes) => runP(() => r.flushPersistence());
        const load = () => runP(() => base.load());

        const roBinding = { ...BINDING_A, access: "read-only" as const };
        routes.bind(ThreadId.make("thread-ro"), roBinding, yield* connect(roBinding, runnerA))();
        yield* flush();
        expect(snapshots).toEqual([]);
        expect(yield* fs.exists(stateFile)).toBe(false);

        const proxyA = yield* connect(BINDING_A, runnerA, { stopTimeoutMs: 1_500 });
        const releaseA = routes.bind(THREAD_A, BINDING_A, proxyA, RUN_A, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        runnerA.onToolCall = async (name) => {
          if (name === "run_shell") await routes.flushPersistence();
        };
        yield* runP(() => callTool(proxyA, "run_shell", { command: "sleep 60" }));
        runnerA.onToolCall = undefined;
        yield* flush();
        expect(snapshots).toHaveLength(2);
        expect(snapshots[0]![0]).toMatchObject({
          threadId: THREAD_A,
          projectId: PROJECT_A,
          cwd: placeholderA,
          ownerRunId: RUN_A,
          uncertainExecute: true,
          hasInFlightExecute: true,
          activeJobIds: [],
          unconfirmedStop: false,
        });
        expect(snapshots[1]![0]).toMatchObject({
          threadId: THREAD_A,
          ownerRunId: RUN_A,
          uncertainExecute: false,
          activeJobIds: ["wc_job_persist_a"],
          ownedJobIds: ["wc_job_persist_a"],
          unconfirmedStop: false,
        });

        runnerA.corruptObserve = true;
        yield* runP(() =>
          callTool(proxyA, "observe_jobs", { items: [{ job_id: "wc_job_persist_a" }] }),
        );
        runnerA.corruptObserve = false;
        releaseA();
        expect((yield* runP(() => routes.prepareStop(THREAD_A))).confirmed).toBe(false);
        yield* flush();
        const savedA = yield* load();
        expect(savedA[0]).toMatchObject({
          threadId: THREAD_A,
          contradictedJobIds: ["wc_job_persist_a"],
          unconfirmedStop: true,
        });

        // A restart reloads persisted locks and blocks writes to the same project until reconciled.
        const restarted = new RemoteRoutes({ persistence: base });
        yield* runP(() => restarted.loadPersistedState());
        expect(restarted.hasPendingStop(THREAD_A)).toBe(true);
        const proxyB = yield* connect(BINDING_B, runnerB, {
          stopTimeoutMs: 1_500,
          mutationRecoveryGraceMs: 1,
          executeRecoveryGraceMs: 1,
        });
        expect(() => restarted.bind(THREAD_B, BINDING_A, proxyB, RUN_B)).toThrow(/reconciled/);
        const releaseB = restarted.bind(THREAD_B, BINDING_B, proxyB, RUN_B, {
          projectId: PROJECT_B,
          cwd: placeholderB,
        });
        runnerB.failExecute = true;
        yield* runP(() =>
          expect(callTool(proxyB, "run_shell", { command: "sleep 5" })).rejects.toThrow(),
        );
        runnerB.failExecute = false;
        runnerB.failWrite = true;
        yield* runP(() =>
          expect(
            callTool(proxyB, "write_project_file", { path: "a.txt", content: "hi" }),
          ).rejects.toThrow(),
        );
        runnerB.failWrite = false;
        yield* flush(restarted);
        const afterRestart = yield* load();
        expect(afterRestart.map((e) => e.threadId).toSorted()).toEqual([THREAD_A, THREAD_B]);
        expect(afterRestart.find((e) => e.threadId === THREAD_A)).toEqual(savedA[0]);
        expect(afterRestart.find((e) => e.threadId === THREAD_B)).toMatchObject({
          threadId: THREAD_B,
          uncertainExecute: true,
          uncertainMutation: true,
        });

        runnerB.jobState = "completed";
        releaseB();
        expect((yield* runP(() => restarted.prepareStop(THREAD_B))).confirmed).toBe(true);
        yield* flush(restarted);
        expect(yield* load()).toEqual(savedA);

        runnerA.stopTransitionsToStopped = true;
        expect((yield* runP(() => routes.prepareStop(THREAD_A))).confirmed).toBe(true);
        yield* flush();
        expect(yield* fs.exists(stateFile)).toBe(false);

        // Corrupt prior file stays fail-closed: writer bind fails, load error logged, file untouched.
        yield* fs.writeFileString(stateFile, "{corrupted-json");
        const errors: Array<{ readonly op: "load" | "save"; readonly error: unknown }> = [];
        const corruptRoutes = new RemoteRoutes({
          persistence: base,
          onPersistenceError: (op, error) => errors.push({ op, error }),
        });
        yield* runP(() => corruptRoutes.loadPersistedState());
        const proxyC = yield* connect(BINDING_B, runnerB);
        expect(() => corruptRoutes.bind(THREAD_B, BINDING_B, proxyC, RUN_B)).toThrow(/corrupted/);
        proxyC.close();
        yield* flush(corruptRoutes);
        expect(yield* fs.readFileString(stateFile)).toBe("{corrupted-json");
        expect(errors).toEqual([
          { op: "load", error: expect.any(RemoteWorkspaceStateCorruptError) },
        ]);
      }),
  );

  it.effect(
    "keeps slow or failing persistence off the execute path and coalesces updates to the latest snapshot",
    () =>
      Effect.gen(function* () {
        const { stateDir, placeholderA } = yield* setupFixture();
        const base = makeFileBackedRemoteRoutesPersistence({ stateDir });
        const runnerA = makeMockRunner("wc_job_persist_a");
        const runnerB = makeMockRunner("wc_job_persist_b");
        const firstSaveEntered = makeGate();
        const releaseFirstSave = makeGate();
        let activeSaves = 0;
        let maxConcurrentSaves = 0;
        let saveCount = 0;
        let savesAtDispatch = -1;
        let failNextSave = false;
        const errors: Array<{ readonly op: "load" | "save"; readonly error: unknown }> = [];

        runnerA.onToolCall = (name) => {
          if (name === "run_shell") savesAtDispatch = saveCount;
        };
        const routes = new RemoteRoutes({
          persistence: {
            load: () => base.load(),
            save: async (entries) => {
              const idx = ++saveCount;
              maxConcurrentSaves = Math.max(maxConcurrentSaves, ++activeSaves);
              try {
                if (idx === 1) {
                  firstSaveEntered.resolve();
                  await releaseFirstSave.promise;
                }
                if (failNextSave) {
                  failNextSave = false;
                  throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
                }
                await base.save(entries);
              } finally {
                activeSaves--;
              }
            },
          },
          onPersistenceError: (op, error) => errors.push({ op, error }),
        });
        yield* runP(() => routes.loadPersistedState());

        const proxyA = yield* connect(BINDING_A, runnerA, {
          executeTimeoutMs: 500,
          stopTimeoutMs: 1_500,
        });
        const releaseA = routes.bind(THREAD_A, BINDING_A, proxyA, RUN_A, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        yield* runP(() => callTool(proxyA, "run_shell", { command: "sleep 60" }));
        expect(savesAtDispatch).toBe(0);
        yield* runP(() => firstSaveEntered.promise);

        // Unrelated execute and rapid updates during blocked save #1 never wait and coalesce.
        const proxyB = yield* connect(BINDING_B, runnerB, { executeTimeoutMs: 500 });
        routes.bind(THREAD_B, BINDING_B, proxyB, RUN_B);
        yield* runP(() => callTool(proxyB, "run_shell", { command: "sleep 60" }));
        runnerA.corruptObserve = true;
        yield* runP(() =>
          callTool(proxyA, "observe_jobs", { items: [{ job_id: "wc_job_persist_a" }] }),
        );
        runnerA.corruptObserve = false;
        releaseA();
        expect((yield* runP(() => routes.prepareStop(THREAD_A))).confirmed).toBe(false);

        releaseFirstSave.resolve();
        yield* runP(() => routes.flushPersistence());
        expect(maxConcurrentSaves).toBe(1);
        expect(saveCount).toBe(2);
        const finalSaved = yield* runP(() => base.load());
        expect(finalSaved.map((e) => e.threadId).toSorted()).toEqual([THREAD_A, THREAD_B]);
        expect(finalSaved.find((e) => e.threadId === THREAD_A)).toMatchObject({
          threadId: THREAD_A,
          activeJobIds: ["wc_job_persist_a"],
          contradictedJobIds: ["wc_job_persist_a"],
          unconfirmedStop: true,
        });

        // Failing save is logged and never fails a remote execute.
        failNextSave = true;
        yield* runP(() => callTool(proxyB, "run_shell", { command: "echo done" }));
        yield* runP(() => routes.flushPersistence());
        expect(errors).toEqual([{ op: "save", error: expect.any(Error) }]);
        expect(saveCount).toBe(4);
      }),
  );

  it.effect(
    "reloads unsettled jobs after restart, blocks bind until observe_jobs confirms terminal, and keeps lock when stop_job fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, secretsDir, stateFile, placeholderA } = yield* setupFixture();
        const runner = makeMockRunner("wc_job_restart_1");
        const opts = makeFileBackedRemoteRoutesOptions({
          stateDir,
          secretsDir,
          transport: runner.transport,
          connectOptions: { stopTimeoutMs: 1_500 },
        });
        const store = makeFileBackedRemoteRoutesPersistence({ stateDir });
        yield* runP(() =>
          store.save([
            {
              threadId: THREAD_A,
              binding: BINDING_A,
              projectId: PROJECT_A,
              cwd: placeholderA,
              ownerRunId: RUN_A,
              activeJobIds: ["wc_job_restart_1"],
              ownedJobIds: ["wc_job_restart_1"],
              uncertainExecute: false,
              unconfirmedStop: false,
            },
          ]),
        );

        const restarted = new RemoteRoutes(opts);
        yield* runP(() => restarted.loadPersistedState());
        expect(restarted.getWriterLockHolder(THREAD_A)).toBe(THREAD_A);
        expect(restarted.needsReconcile(THREAD_A)).toBe(true);
        const proxyB = yield* connect(BINDING_A, runner);
        expect(() => restarted.bind(THREAD_A, BINDING_A, proxyB, RUN_A)).toThrow(/reconciled/);
        expect(() => restarted.bind(THREAD_B, BINDING_A, proxyB, RUN_B)).toThrow(/reconciled/);
        const running = yield* runP(() => restarted.reconcileProject(BINDING_A.remoteProject));
        expect(running.confirmed).toBe(false);
        expect(running.detail).toContain("wc_job_restart_1");
        expect(runner.calls).toContain("observe_jobs");
        expect(runner.calls).not.toContain("stop_job");

        for (const [stopMode, listMode] of [
          ["http_503", "empty"],
          ["mcp_error", "running_only_empty"],
        ] as const) {
          runner.stopMode = stopMode;
          runner.observeMode = "transient_error";
          runner.listMode = listMode;
          expect((yield* runP(() => restarted.prepareStop(THREAD_A))).confirmed).toBe(false);
          expect(restarted.getWriterLockHolder(THREAD_A)).toBe(THREAD_A);
        }
        runner.stopMode = "ok";
        runner.observeMode = "unavailable";
        expect((yield* runP(() => restarted.prepareStop(THREAD_A))).confirmed).toBe(false);

        runner.observeMode = "normal";
        runner.listMode = "normal";
        runner.jobState = "stopped";
        expect(
          (yield* runP(() => restarted.reconcileProject(BINDING_A.remoteProject))).confirmed,
        ).toBe(true);
        expect(restarted.hasConfirmedStop(THREAD_A, (o) => o === RUN_A)).toBe(true);
        yield* runP(() => restarted.flushPersistence());
        expect(yield* fs.exists(stateFile)).toBe(false);
        restarted.bind(THREAD_B, BINDING_A, proxyB, RUN_B, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        })();
        yield* runP(() => restarted.flushPersistence());

        // Duplicate remoteProject across threads fails closed without granting writer locks.
        yield* fs.writeFileString(
          stateFile,
          JSON.stringify({
            version: 1,
            entries: [
              {
                ...unsettled,
                threadId: THREAD_A,
                activeJobIds: ["wc_job_1"],
                uncertainExecute: false,
              },
              {
                ...unsettled,
                threadId: THREAD_B,
                activeJobIds: ["wc_job_2"],
                uncertainExecute: false,
              },
            ],
          }),
        );
        const dupErrors: Array<unknown> = [];
        const dupRoutes = new RemoteRoutes({
          persistence: store,
          onPersistenceError: (_op, err) => dupErrors.push(err),
        });
        yield* runP(() => dupRoutes.loadPersistedState());
        expect(dupErrors).toEqual([expect.objectContaining({ reason: "duplicate_entry" })]);
        expect(() => dupRoutes.bind(THREAD_A, BINDING_A, proxyB, RUN_A)).toThrow(/corrupted/);
        expect(yield* runP(() => dupRoutes.reconcilePersisted())).toMatchObject({
          corrupt: true,
          unconfirmed: 1,
        });
      }),
  );

  it.effect(
    "reconciles a released writer with pending work observe-only when another thread wakes, while preserving same-thread rebind",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, secretsDir, stateFile, placeholderA } = yield* setupFixture();
        let jobTerminal = false;
        const runnerCalls: Array<string> = [];
        const transport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method?: string;
            params?: { name?: string };
          };
          const id = req.id ?? 1;
          if (req.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
                  },
                },
              },
              { headers: { "mcp-session-id": "s-released-reconcile" } },
            );
          }
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                tools: [
                  {
                    name: "list_project_files",
                    inputSchema: { type: "object", properties: { project: { type: "string" } } },
                  },
                  {
                    name: "run_shell",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, command: { type: "string" } },
                    },
                  },
                  {
                    name: "observe_jobs",
                    inputSchema: { type: "object", properties: { items: { type: "array" } } },
                  },
                  {
                    name: "stop_job",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, job_id: { type: "string" } },
                    },
                  },
                  {
                    name: "list_jobs",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, status: { type: "string" } },
                    },
                  },
                  {
                    name: "fence_execution_requests",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, items: { type: "array" } },
                    },
                  },
                ],
              },
            });
          }
          const name = req.params?.name ?? "";
          runnerCalls.push(name);
          if (name === "list_project_files") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                structuredContent: { success: true, output: { files: ["README.md"] }, error: null },
                content: [{ type: "text", text: "README.md\n" }],
              },
            });
          }
          if (name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                structuredContent: {
                  success: true,
                  output: {
                    promoted_to_job: true,
                    job_id: "wc_job_child_1",
                    lifecycle: "running",
                    terminal: false,
                    server_recovery_state: "none",
                    current_admission_seq: 2,
                  },
                  error: null,
                },
                content: [{ type: "text", text: "pending\nstdout:\nrunning child task\n" }],
              },
            });
          }
          if (name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                structuredContent: {
                  success: true,
                  output: {
                    items: [
                      {
                        index: 0,
                        job_id: "wc_job_child_1",
                        success: true,
                        output: {
                          job_id: "wc_job_child_1",
                          lifecycle: jobTerminal ? "timed_out" : "running",
                          terminal: jobTerminal,
                          server_recovery_state: "none",
                        },
                      },
                    ],
                  },
                  error: null,
                },
                content: [{ type: "text", text: jobTerminal ? "timeout" : "pending" }],
              },
            });
          }
          return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
        };

        const routes = new RemoteRoutes(
          makeFileBackedRemoteRoutesOptions({
            stateDir,
            secretsDir,
            transport,
            connectOptions: { stopTimeoutMs: 1_500 },
          }),
        );
        yield* runP(() => routes.loadPersistedState());

        const childProxy1 = yield* runP(() => connectWorkspace(BINDING_A, "test-token", transport));
        const releaseChild1 = routes.bind(THREAD_A, BINDING_A, childProxy1, RUN_A, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        yield* runP(() =>
          childProxy1.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "long-cmd" } },
          }),
        );
        // Normal turn exit (no prepareStop): proxy closes and moves into pendingStopEntries with live proxy.
        releaseChild1();
        expect(routes.hasUnreconciledWriter(BINDING_A.remoteProject)).toBe(true);
        expect(routes.hasUnreconciledWriter(BINDING_A.remoteProject, THREAD_B)).toBe(true);
        expect(routes.hasUnreconciledWriter(BINDING_A.remoteProject, THREAD_A)).toBe(false);

        // While the job is still running, another thread's reconcileProject is observe-only and fails closed.
        const stillRunning = yield* runP(() => routes.reconcileProject(BINDING_A.remoteProject));
        expect(stillRunning.confirmed).toBe(false);
        expect(stillRunning.detail).toContain("wc_job_child_1");
        expect(runnerCalls).toContain("observe_jobs");
        expect(runnerCalls).not.toContain("stop_job");
        const parentProxy = yield* runP(() => connectWorkspace(BINDING_A, "test-token", transport));
        expect(() =>
          routes.bind(THREAD_B, BINDING_A, parentProxy, RUN_B, {
            projectId: PROJECT_A,
            cwd: placeholderA,
          }),
        ).toThrow(/busy/i);

        // Same-thread rebind still works while the job is active and adopts pending state.
        const childProxy2 = yield* runP(() => connectWorkspace(BINDING_A, "test-token", transport));
        const releaseChild2 = routes.bind(THREAD_A, BINDING_A, childProxy2, RUN_A, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        expect(childProxy2.exportPendingState?.().activeJobIds).toEqual(["wc_job_child_1"]);
        releaseChild2();

        // Once the job reaches terminal on the runner, reconcileProject confirms and releases the writer lock.
        jobTerminal = true;
        const settled = yield* runP(() => routes.reconcileProject(BINDING_A.remoteProject));
        expect(settled.confirmed).toBe(true);
        expect(runnerCalls).not.toContain("stop_job");
        expect(routes.hasUnreconciledWriter(BINDING_A.remoteProject)).toBe(false);
        expect(routes.hasConfirmedStop(THREAD_A, (o) => o === RUN_A)).toBe(true);
        yield* runP(() => routes.flushPersistence());
        expect(yield* fs.exists(stateFile)).toBe(false);

        const releaseParent = routes.bind(THREAD_B, BINDING_A, parentProxy, RUN_B, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        releaseParent();
        parentProxy.close();
        childProxy1.close();
        childProxy2.close();
      }),
  );

  it.effect(
    "serializes concurrent observe-only reconcileProject and prepareStop without letting stale active observations re-activate a stopped job",
    () =>
      Effect.gen(function* () {
        const { stateDir, secretsDir, placeholderA } = yield* setupFixture();
        let stopRequested = false;
        let observeCount = 0;
        const firstObserveStarted = Promise.withResolvers<void>();
        const releaseFirstObserve = Promise.withResolvers<void>();
        const transport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method?: string;
            params?: { name?: string };
          };
          const id = req.id ?? 1;
          if (req.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
                  },
                },
              },
              { headers: { "mcp-session-id": "s-concurrent-stop-reconcile" } },
            );
          }
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                tools: [
                  {
                    name: "list_project_files",
                    inputSchema: { type: "object", properties: { project: { type: "string" } } },
                  },
                  {
                    name: "run_shell",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, command: { type: "string" } },
                    },
                  },
                  {
                    name: "observe_jobs",
                    inputSchema: { type: "object", properties: { items: { type: "array" } } },
                  },
                  {
                    name: "stop_job",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, job_id: { type: "string" } },
                    },
                  },
                  {
                    name: "list_jobs",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, status: { type: "string" } },
                    },
                  },
                  {
                    name: "fence_execution_requests",
                    inputSchema: {
                      type: "object",
                      properties: { project: { type: "string" }, items: { type: "array" } },
                    },
                  },
                ],
              },
            });
          }
          const name = req.params?.name ?? "";
          if (name === "list_project_files") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                structuredContent: { success: true, output: { files: ["README.md"] }, error: null },
                content: [{ type: "text", text: "README.md\n" }],
              },
            });
          }
          if (name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                structuredContent: {
                  success: true,
                  output: {
                    promoted_to_job: true,
                    job_id: "wc_job_race_1",
                    lifecycle: "running",
                    terminal: false,
                    server_recovery_state: "none",
                    current_admission_seq: 2,
                  },
                  error: null,
                },
                content: [{ type: "text", text: "pending\nstdout:\nrunning\n" }],
              },
            });
          }
          if (name === "stop_job") {
            stopRequested = true;
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                structuredContent: {
                  success: true,
                  output: {
                    job_id: "wc_job_race_1",
                    project: BINDING_A.remoteProject,
                    status_before: "running",
                    status_after: "stop_requested",
                    terminal: false,
                    server_recovery_state: "none",
                    stop_effect: "requested",
                  },
                  error: null,
                },
                content: [{ type: "text", text: "stop_effect: requested\n" }],
              },
            });
          }
          if (name === "observe_jobs") {
            observeCount += 1;
            if (observeCount === 1) {
              firstObserveStarted.resolve();
              await releaseFirstObserve.promise;
              return Response.json({
                jsonrpc: "2.0",
                id,
                result: {
                  structuredContent: {
                    success: true,
                    output: {
                      items: [
                        {
                          index: 0,
                          job_id: "wc_job_race_1",
                          success: true,
                          output: {
                            job_id: "wc_job_race_1",
                            lifecycle: "running",
                            terminal: false,
                            server_recovery_state: "none",
                          },
                        },
                      ],
                    },
                    error: null,
                  },
                  content: [{ type: "text", text: "pending" }],
                },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                structuredContent: {
                  success: true,
                  output: {
                    items: [
                      {
                        index: 0,
                        job_id: "wc_job_race_1",
                        success: true,
                        output: {
                          job_id: "wc_job_race_1",
                          lifecycle: stopRequested ? "stopped" : "running",
                          terminal: stopRequested,
                          server_recovery_state: "none",
                        },
                      },
                    ],
                  },
                  error: null,
                },
                content: [{ type: "text", text: stopRequested ? "stopped" : "pending" }],
              },
            });
          }
          return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
        };

        const routes = new RemoteRoutes(
          makeFileBackedRemoteRoutesOptions({
            stateDir,
            secretsDir,
            transport,
            connectOptions: { stopTimeoutMs: 2_000 },
          }),
        );
        yield* runP(() => routes.loadPersistedState());
        const proxyA = yield* runP(() => connectWorkspace(BINDING_A, "test-token", transport));
        const releaseA = routes.bind(THREAD_A, BINDING_A, proxyA, RUN_A, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        yield* runP(() =>
          proxyA.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "race-cmd" } },
          }),
        );
        releaseA();

        const reconcilePromise = routes.reconcileProject(BINDING_A.remoteProject);
        yield* runP(() => firstObserveStarted.promise);
        // Start prepareStop while observe-only reconcileProject is still awaiting observe_jobs.
        const stopPromise = routes.prepareStop(THREAD_A);
        releaseFirstObserve.resolve();

        const [reconcileRes, stopRes] = yield* runP(() =>
          Promise.all([reconcilePromise, stopPromise]),
        );
        expect(reconcileRes.confirmed).toBe(false);
        expect(stopRes.confirmed).toBe(true);
        expect(proxyA.hasPendingStopWork?.()).toBe(false);
        expect(routes.hasPendingStop(THREAD_A)).toBe(false);

        const proxyB = yield* runP(() => connectWorkspace(BINDING_A, "test-token", transport));
        const releaseB = routes.bind(THREAD_B, BINDING_A, proxyB, RUN_B, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        releaseB();
        proxyA.close();
        proxyB.close();
      }),
  );
});
