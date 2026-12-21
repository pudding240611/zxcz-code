import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import { makeIsServerInternalPath, remoteWorkspaceStateFile } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { RemoteRoutes, type RemoteBinding } from "./RemoteBinding.ts";
import {
  makeFileBackedRemoteRoutesPersistence,
  RemoteWorkspaceStateCorruptError,
  type PersistedUnsettledRemoteWorkspace,
} from "./RemotePersistence.ts";
import { connectWorkspace, type ConnectWorkspaceOptions } from "./RemotePolicy.ts";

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
  ["list_project_files", ["project", "path"]],
  ["write_project_file", ["project", "path", "content"]],
  ["run_shell", ["project", "command"]],
  ["observe_jobs", ["items"]],
  ["stop_job", ["project", "job_id"]],
  ["call_runtime_tool", ["tool", "arguments"]],
].map(([name, props]) => ({
  name,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(
      (props as ReadonlyArray<string>).map((p) => [
        p,
        { type: p === "items" ? "array" : p === "arguments" ? "object" : "string" },
      ]),
    ),
  },
}));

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
  yield* fs.makeDirectory(config.stateDir, { recursive: true });
  return {
    baseDir,
    stateDir: config.stateDir,
    stateFile: path.join(config.stateDir, remoteWorkspaceStateFile),
    configLayer: ServerConfig.layer(config).pipe(Layer.provideMerge(NodeServices.layer)),
    placeholderA: path.join(baseDir, ".zxcz-remote", PROJECT_A),
    placeholderB: path.join(baseDir, ".zxcz-remote", PROJECT_B),
  };
});

function makeMockRunner(jobId: string) {
  const rpc = (id: unknown, result: unknown, headers?: Record<string, string>) =>
    Response.json({ jsonrpc: "2.0", id, result }, headers ? { headers } : undefined);
  const text = (id: unknown, body: string) => rpc(id, { content: [{ type: "text", text: body }] });
  const state = {
    jobState: "running" as "running" | "stopped" | "completed",
    stopTransitionsToStopped: false,
    failExecute: false,
    failWrite: false,
    corruptObserve: false,
    onToolCall: undefined as ((name: string) => void) | undefined,
  };
  const transport = (async (_input: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (req.method === "initialize") {
      return rpc(
        req.id,
        { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        { "mcp-session-id": "sess-1" },
      );
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 204 });
    if (req.method === "tools/list") return rpc(req.id, { tools: MOCK_TOOLS });
    const name = req.params?.name;
    const args = req.params?.arguments ?? {};
    if (typeof name === "string") state.onToolCall?.(name);
    if (name === "list_project_files") return text(req.id, "README.md\n");
    if (name === "write_project_file") {
      return state.failWrite ? new Response("Unavailable", { status: 503 }) : text(req.id, "ok");
    }
    if (name === "run_shell") {
      if (state.failExecute) return new Response("Unavailable", { status: 503 });
      return args.command === "echo done"
        ? text(req.id, "completed; exit_code: 0\ndone\n")
        : text(req.id, `running\njob_id: ${jobId}\n`);
    }
    if (name === "stop_job") {
      const id = String(args.job_id ?? "");
      if (state.stopTransitionsToStopped && id === jobId) state.jobState = "stopped";
      return text(req.id, `job_id: ${id}\nstatus: ${state.jobState}\n`);
    }
    if (name === "observe_jobs") {
      if (state.corruptObserve) return text(req.id, "unparseable-observe-output");
      const id = (args.items as Array<{ job_id?: string }> | undefined)?.[0]?.job_id ?? jobId;
      const st = state.jobState === "running" ? "running" : `${state.jobState}; exit_code: 0`;
      return text(req.id, `${st}\njob_id: ${id}\n`);
    }
    if (name === "call_runtime_tool" && args.tool === "list_jobs") {
      return text(
        req.id,
        state.jobState === "running" ? `running\njob_id: ${jobId}\n` : "No jobs.\n",
      );
    }
    return Response.json({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "bad" } });
  }) as typeof fetch;
  return Object.assign(state, { transport });
}

const expectCorrupt = (fn: () => unknown, reason: string, label: string) => {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(RemoteWorkspaceStateCorruptError);
  expect((caught as RemoteWorkspaceStateCorruptError).reason, label).toBe(reason);
};

effectIt.layer(NodeServices.layer)("RemotePersistence", (it) => {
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

        expect(persistence.load()).toEqual([]);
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

        // Round trip + atomic replace + permissions + cleanup on empty.
        persistence.save([entryA]);
        expect(persistence.load()).toEqual([entryA]);
        expect((yield* fs.lstat(stateFile)).mode & 0o777).toBe(0o600);
        expect(yield* listTmp()).toEqual([]);

        persistence.save([entryA, entryB]);
        expect(persistence.load()).toEqual([entryA, entryB]);
        expect(yield* listTmp()).toEqual([]);

        // Internal path protection covers state file, temp files, and symlinks.
        const symlinkPath = path.join(baseDir, "alias-state.json");
        yield* fs.symlink(stateFile, symlinkPath);
        const isInternal = yield* makeIsServerInternalPath.pipe(Effect.provide(configLayer));
        expect(yield* isInternal(stateFile)).toBe(true);
        expect(yield* isInternal(`${stateFile}.12345.1.tmp`)).toBe(true);
        expect(yield* isInternal(symlinkPath)).toBe(true);
        expect(yield* isInternal(path.join(stateDir, "unrelated.json"))).toBe(false);

        persistence.save([]);
        expect(yield* fs.exists(stateFile)).toBe(false);
        expect(persistence.load()).toEqual([]);

        // Corrupt, invalid, duplicate, and symlink files all fail closed.
        const wrap = (...entries: ReadonlyArray<unknown>) =>
          JSON.stringify({ version: 1, entries });
        const bad: ReadonlyArray<readonly [string, string, string]> = [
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
          ["grace", wrap({ ...entryB, uncertainMutationGraceRemainingMs: -1 }), "invalid_entry"],
          ["cwd", wrap({ ...entryB, cwd: "/tmp/not-a-placeholder" }), "invalid_entry"],
          [
            "dup thread",
            wrap(entryB, { ...entryB, binding: BINDING_A, projectId: PROJECT_A, cwd: undefined }),
            "duplicate_entry",
          ],
          ["dup project", wrap(entryB, { ...entryB, threadId: THREAD_A }), "duplicate_entry"],
        ];
        for (const [label, content, reason] of bad) {
          yield* fs.writeFileString(stateFile, content);
          expectCorrupt(() => persistence.load(), reason, label);
        }

        const external = path.join(baseDir, "external.json");
        yield* fs.writeFileString(external, wrap());
        yield* fs.remove(stateFile, { force: true });
        yield* fs.symlink(external, stateFile);
        expectCorrupt(() => persistence.load(), "invalid_file_type", "symlink");

        // Failed atomic replace cleans up its unpublished temp file.
        yield* fs.remove(stateFile, { force: true });
        yield* fs.makeDirectory(stateFile, { recursive: true });
        expect(() => persistence.save([entryA])).toThrow();
        expect(yield* listTmp()).toEqual([]);
      }),
  );

  it.effect(
    "writes unsettled state on changes and removes entries only on confirmed clean release",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir, stateFile, placeholderA, placeholderB } = yield* setupFixture();
        const base = makeFileBackedRemoteRoutesPersistence({ stateDir });
        const snapshots: Array<ReadonlyArray<PersistedUnsettledRemoteWorkspace>> = [];
        const runnerA = makeMockRunner("wc_job_persist_a");
        const runnerB = makeMockRunner("wc_job_persist_b");
        let snapshotsAtDispatch = -1;
        runnerA.onToolCall = (name) => {
          if (name === "run_shell") snapshotsAtDispatch = snapshots.length;
        };

        const routes = new RemoteRoutes({
          persistence: {
            load: () => base.load(),
            save: (entries) => {
              snapshots.push(entries.map((e) => ({ ...e })));
              base.save(entries);
            },
          },
        });
        const connect = (
          binding: RemoteBinding,
          runner: ReturnType<typeof makeMockRunner>,
          opts?: ConnectWorkspaceOptions,
        ) => Effect.promise(() => connectWorkspace(binding, "tok", runner.transport, opts));
        const call = (
          proxy: Awaited<ReturnType<typeof connectWorkspace>>,
          name: string,
          args: Record<string, unknown>,
        ) => proxy.handle({ method: "tools/call", params: { name, arguments: args } });

        // Read-only binds never write persistence records.
        const roBinding = { ...BINDING_A, access: "read-only" as const };
        routes.bind(ThreadId.make("thread-ro"), roBinding, yield* connect(roBinding, runnerA))();
        expect(snapshots).toEqual([]);
        expect(yield* fs.exists(stateFile)).toBe(false);

        // Reservation persists before dispatch and transitions atomically without an empty gap.
        const proxyA = yield* connect(BINDING_A, runnerA, { stopTimeoutMs: 1_500 });
        const releaseA = routes.bind(THREAD_A, BINDING_A, proxyA, RUN_A, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        yield* Effect.promise(() => call(proxyA, "run_shell", { command: "sleep 60" }));
        expect(snapshotsAtDispatch).toBe(1);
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

        // Contradicted observe_jobs persists contradictedJobIds; release + failed stop keep entry.
        runnerA.corruptObserve = true;
        yield* Effect.promise(() =>
          call(proxyA, "observe_jobs", { items: [{ job_id: "wc_job_persist_a" }] }),
        );
        runnerA.corruptObserve = false;
        expect(base.load()[0]?.contradictedJobIds).toEqual(["wc_job_persist_a"]);
        releaseA();
        expect(base.load()).toHaveLength(1);
        expect((yield* Effect.promise(() => routes.prepareStop(THREAD_A))).confirmed).toBe(false);
        expect(base.load()[0]).toMatchObject({ threadId: THREAD_A, unconfirmedStop: true });

        // Second unsettled thread records uncertainExecute + uncertainMutation flags.
        const proxyB = yield* connect(BINDING_B, runnerB, {
          stopTimeoutMs: 1_500,
          mutationRecoveryGraceMs: 1,
          executeRecoveryGraceMs: 1,
        });
        const releaseB = routes.bind(THREAD_B, BINDING_B, proxyB, RUN_B, {
          projectId: PROJECT_B,
          cwd: placeholderB,
        });
        runnerB.failExecute = true;
        yield* Effect.promise(() =>
          expect(call(proxyB, "run_shell", { command: "sleep 5" })).rejects.toThrow(),
        );
        runnerB.failExecute = false;
        runnerB.failWrite = true;
        yield* Effect.promise(() =>
          expect(
            call(proxyB, "write_project_file", { path: "a.txt", content: "hi" }),
          ).rejects.toThrow(),
        );
        runnerB.failWrite = false;
        expect(base.load().find((e) => e.threadId === THREAD_B)).toMatchObject({
          threadId: THREAD_B,
          uncertainExecute: true,
          uncertainMutation: true,
        });

        // Confirmed stop removes only threadA; fresh RemoteRoutes stays write-only at startup.
        runnerA.stopTransitionsToStopped = true;
        expect((yield* Effect.promise(() => routes.prepareStop(THREAD_A))).confirmed).toBe(true);
        expect(base.load().map((e) => e.threadId)).toEqual([THREAD_B]);
        const freshRoutes = new RemoteRoutes({ persistence: base });
        expect(freshRoutes.hasPendingStop(THREAD_B)).toBe(false);
        freshRoutes.bind(THREAD_B, BINDING_B, yield* connect(BINDING_B, runnerB), RUN_B)();

        // Confirmed clean release of last unsettled thread and clean execute both leave no file.
        runnerB.jobState = "completed";
        releaseB();
        expect((yield* Effect.promise(() => routes.prepareStop(THREAD_B))).confirmed).toBe(true);
        expect(yield* fs.exists(stateFile)).toBe(false);

        const proxyDone = yield* connect(BINDING_A, runnerA);
        const releaseDone = routes.bind(THREAD_A, BINDING_A, proxyDone, RUN_A, {
          projectId: PROJECT_A,
          cwd: placeholderA,
        });
        yield* Effect.promise(() => call(proxyDone, "run_shell", { command: "echo done" }));
        releaseDone();
        expect(yield* fs.exists(stateFile)).toBe(false);
      }),
  );
});
