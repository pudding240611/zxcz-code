import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect, it, it as effectIt } from "@effect/vitest";

import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerConfig } from "../config.ts";
import {
  DEFAULT_WRITE_LOCK_QUEUE_LIMIT,
  REMOTE_MANAGED_WORKTREES_UNSUPPORTED_MESSAGE,
  REMOTE_WRITE_LOCK_CANCELLED_MESSAGE,
  REMOTE_WRITE_LOCK_QUEUE_FULL_MESSAGE,
  REMOTE_WRITE_LOCK_TIMEOUT_MESSAGE,
  type RemoteBinding,
  RemoteRoutes,
  selectBinding,
  supportsManagedRemoteWorktrees,
} from "./RemoteBinding.ts";
import {
  captureRemoteCheckpointIfRemote,
  deleteRemoteCheckpointsIfRemote,
  parseZxczExperimentalCapabilities,
  probeRemoteCheckpointsSupportedIfRemote,
  REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE,
  REMOTE_ROLLBACK_ACTIVE_JOBS_MESSAGE,
  REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
  REMOTE_ROLLBACK_WRITE_LOCK_REQUIRED_MESSAGE,
  restoreRemoteCheckpointIfRemote,
} from "./RemoteGitAdapter.ts";
import type { RemoteWorkspaceProxy } from "./RemotePolicy.ts";

const PROJECT_ID = ProjectId.make("proj_remote_cp");
const REMOTE_PROJECT = "agent:seattle:demo";
const MCP_ENDPOINT = "http://127.0.0.1:18443/mcp";

const WRITE_BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: MCP_ENDPOINT,
  remoteProject: REMOTE_PROJECT,
  runnerId: "seattle",
  access: "write",
};

const READONLY_BINDING: RemoteBinding = {
  ...WRITE_BINDING,
  access: "read-only",
};

function makeProxy(): RemoteWorkspaceProxy {
  return {
    handle: async () => ({}),
    close: () => {},
    hasPendingStopWork: () => false,
  };
}

function makeCheckpointMcpTransport(
  handler: (tool: string, args: Record<string, unknown>) => { output?: unknown; error?: string },
  options: {
    readonly remoteCheckpoints?: boolean;
    readonly managedWorktrees?: boolean;
    readonly tools?: ReadonlyArray<string>;
  } = {},
): typeof fetch {
  const tools = options.tools ?? ["capture_checkpoint", "restore_checkpoint", "delete_checkpoints"];
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: string | number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const jsonResp = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "sess-cp-test",
        },
      });
    if (body.method === "initialize") {
      return jsonResp({
        protocolVersion: "2025-03-26",
        capabilities: {
          experimental: {
            zxcz: {
              surface: "zxcz-v1",
              current_admission_seq: 1,
              supported_tools: [...tools],
              git_snapshot: true,
              multi_repo: false,
              ...(options.remoteCheckpoints ? { remote_checkpoints: true } : {}),
              ...(options.managedWorktrees ? { managed_worktrees: true } : {}),
            },
          },
        },
      });
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "tools/list") {
      return jsonResp({ tools: tools.map((name) => ({ name })) });
    }
    if (body.method === "tools/call") {
      const name = body.params?.name ?? "";
      const args = body.params?.arguments ?? {};
      const res = handler(name, args);
      const success = res.error === undefined;
      return jsonResp({
        isError: !success,
        structuredContent: {
          success,
          output: res.output ?? {},
          error: res.error ?? null,
        },
        content: [{ type: "text", text: JSON.stringify(res.output ?? {}) }],
      });
    }
    return jsonResp({});
  }) as typeof fetch;
}

const makeRemoteFixture = (access: "write" | "read-only" = "write") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-remote-cp-" }),
    );
    const stateDir = path.join(baseDir, "userdata");
    const placeholder = path.join(baseDir, ".zxcz-remote", PROJECT_ID);
    yield* fs.makeDirectory(placeholder, { recursive: true });
    yield* fs.chmod(placeholder, 0o555);
    const secretsDir = path.join(stateDir, "secrets");
    yield* fs.makeDirectory(secretsDir, { recursive: true });
    const tokenFile = path.join(secretsDir, `workspace-${PROJECT_ID}.token`);
    yield* fs.writeFileString(tokenFile, "tok_test_cp_secret\n");
    yield* fs.chmod(tokenFile, 0o600);
    yield* fs.writeFileString(
      path.join(stateDir, remoteWorkspaceBindingFile),
      JSON.stringify({
        projects: {
          [PROJECT_ID]: access === "write" ? WRITE_BINDING : READONLY_BINDING,
        },
      }),
    );
    const layer = Layer.succeed(ServerConfig, {
      stateDir,
      secretsDir,
    } as unknown as ServerConfig["Service"]);
    return { placeholder, layer };
  });

describe("Remote checkpoints capability negotiation & RPCs", () => {
  it("parses experimental.zxcz remote_checkpoints and managed_worktrees flags", () => {
    expect(
      parseZxczExperimentalCapabilities({
        capabilities: {
          experimental: { zxcz: { remote_checkpoints: true, managed_worktrees: true } },
        },
      }),
    ).toEqual({ remoteCheckpoints: true, managedWorktrees: true });
    expect(parseZxczExperimentalCapabilities({})).toEqual({
      remoteCheckpoints: false,
      managedWorktrees: false,
    });
    expect(supportsManagedRemoteWorktrees({ managedWorktrees: true })).toBe(true);
    expect(supportsManagedRemoteWorktrees({ managedWorktrees: false })).toBe(false);
  });

  effectIt.effect(
    "fails closed on legacy runners without remote_checkpoints capability and succeeds when advertised",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeRemoteFixture("write");
        const seenCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
        const legacyTransport = makeCheckpointMcpTransport(
          (tool, args) => {
            seenCalls.push({ tool, args });
            return { output: {} };
          },
          { remoteCheckpoints: false },
        );

        yield* Effect.gen(function* () {
          const probeLegacy = yield* probeRemoteCheckpointsSupportedIfRemote(fixture.placeholder, {
            transport: legacyTransport,
            enableSessionPool: false,
          });
          expect(probeLegacy).toBe(false);

          const captureErr = yield* Effect.flip(
            captureRemoteCheckpointIfRemote(
              { cwd: fixture.placeholder, threadId: "t1", checkpointId: "cp_1", ordinal: 1 },
              { transport: legacyTransport, enableSessionPool: false },
            ),
          );
          expect(captureErr.detail).toBe(REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE);

          const restoreErr = yield* Effect.flip(
            restoreRemoteCheckpointIfRemote(
              {
                cwd: fixture.placeholder,
                threadId: "t1",
                checkpointId: "cp_1",
                hasActiveRemoteJobs: false,
                holdsWriteLock: true,
              },
              { transport: legacyTransport, enableSessionPool: false },
            ),
          );
          expect(restoreErr.detail).toBe(REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE);
          expect(seenCalls).toHaveLength(0);

          // Preconditions: active jobs or missing write lock fail closed with zero RPCs.
          const activeJobsErr = yield* Effect.flip(
            restoreRemoteCheckpointIfRemote(
              {
                cwd: fixture.placeholder,
                threadId: "t1",
                checkpointId: "cp_1",
                hasActiveRemoteJobs: true,
                holdsWriteLock: true,
              },
              { transport: legacyTransport, enableSessionPool: false },
            ),
          );
          expect(activeJobsErr.detail).toBe(REMOTE_ROLLBACK_ACTIVE_JOBS_MESSAGE);

          const noLockErr = yield* Effect.flip(
            restoreRemoteCheckpointIfRemote(
              {
                cwd: fixture.placeholder,
                threadId: "t1",
                checkpointId: "cp_1",
                hasActiveRemoteJobs: false,
                holdsWriteLock: false,
              },
              { transport: legacyTransport, enableSessionPool: false },
            ),
          );
          expect(noLockErr.detail).toBe(REMOTE_ROLLBACK_WRITE_LOCK_REQUIRED_MESSAGE);

          // Capable runner succeeds for capture, restore, and delete.
          const treeSha = "a".repeat(40);
          const headSha = "b".repeat(40);
          const capableTransport = makeCheckpointMcpTransport(
            (tool, args) => {
              seenCalls.push({ tool, args });
              if (tool === "capture_checkpoint") {
                return {
                  output: {
                    checkpoint_id: args.checkpoint_id,
                    tree_sha: treeSha,
                    head_sha: headSha,
                  },
                };
              }
              if (tool === "restore_checkpoint") {
                return { output: { checkpoint_id: args.checkpoint_id, restored: true } };
              }
              if (tool === "delete_checkpoints") {
                return { output: { deleted: args.checkpoint_ids } };
              }
              return { output: {} };
            },
            { remoteCheckpoints: true },
          );

          const probeCapable = yield* probeRemoteCheckpointsSupportedIfRemote(fixture.placeholder, {
            transport: capableTransport,
            enableSessionPool: false,
          });
          expect(probeCapable).toBe(true);

          const captured = yield* captureRemoteCheckpointIfRemote(
            { cwd: fixture.placeholder, threadId: "t1", checkpointId: "cp_1", ordinal: 1 },
            { transport: capableTransport, enableSessionPool: false },
          );
          expect(captured).toEqual({ checkpointId: "cp_1", treeSha, headSha });

          const restored = yield* restoreRemoteCheckpointIfRemote(
            {
              cwd: fixture.placeholder,
              threadId: "t1",
              checkpointId: "cp_1",
              hasActiveRemoteJobs: false,
              holdsWriteLock: true,
            },
            { transport: capableTransport, enableSessionPool: false },
          );
          expect(restored).toEqual({ checkpointId: "cp_1", restored: true });

          const deleted = yield* deleteRemoteCheckpointsIfRemote(
            { cwd: fixture.placeholder, threadId: "t1", checkpointIds: ["cp_2", "cp_3"] },
            { transport: capableTransport, enableSessionPool: false },
          );
          expect(deleted).toEqual({ deleted: ["cp_2", "cp_3"] });
          expect(seenCalls.map((c) => c.tool)).toEqual([
            "capture_checkpoint",
            "restore_checkpoint",
            "delete_checkpoints",
          ]);

          // Missing explicit restored: true or mismatched checkpoint_id fails closed.
          const unconfirmedRestoreTransport = makeCheckpointMcpTransport(
            () => ({ output: { checkpoint_id: "cp_1" } }),
            { remoteCheckpoints: true },
          );
          const unconfirmedErr = yield* Effect.flip(
            restoreRemoteCheckpointIfRemote(
              {
                cwd: fixture.placeholder,
                threadId: "t1",
                checkpointId: "cp_1",
                hasActiveRemoteJobs: false,
                holdsWriteLock: true,
              },
              { transport: unconfirmedRestoreTransport, enableSessionPool: false },
            ),
          );
          expect(unconfirmedErr.detail).toContain("did not confirm checkpoint restore");

          const mismatchRestoreTransport = makeCheckpointMcpTransport(
            () => ({ output: { checkpoint_id: "cp_other", restored: true } }),
            { remoteCheckpoints: true },
          );
          const mismatchErr = yield* Effect.flip(
            restoreRemoteCheckpointIfRemote(
              {
                cwd: fixture.placeholder,
                threadId: "t1",
                checkpointId: "cp_1",
                hasActiveRemoteJobs: false,
                holdsWriteLock: true,
              },
              { transport: mismatchRestoreTransport, enableSessionPool: false },
            ),
          );
          expect(mismatchErr.detail).toContain("target mismatch");
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("fails closed on read-only remote binding for checkpoint mutations", () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture("read-only");
      const transport = makeCheckpointMcpTransport(() => ({ output: {} }), {
        remoteCheckpoints: true,
      });
      yield* Effect.gen(function* () {
        const err = yield* Effect.flip(
          captureRemoteCheckpointIfRemote(
            { cwd: fixture.placeholder, threadId: "t1", checkpointId: "cp_1" },
            { transport, enableSessionPool: false },
          ),
        );
        expect(err.detail).toBe(REMOTE_ROLLBACK_READ_ONLY_MESSAGE);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("RemoteBinding bounded FIFO write-lock queue & managed_worktrees", () => {
  it("enforces bounded FIFO ordering (default cap 4), timeout, abort, and parent-child handoff priority", async () => {
    expect(DEFAULT_WRITE_LOCK_QUEUE_LIMIT).toBe(4);
    const routes = new RemoteRoutes();
    const t0 = ThreadId.make("thread-holder");
    const releaseHolder = routes.bind(t0, WRITE_BINDING, makeProxy());
    expect(routes.holdsWriteLock(t0)).toBe(true);

    const acquiredOrder: string[] = [];
    const queuedReleases: Array<() => void> = [];
    const acquireSignals: Array<Promise<void>> = [];
    const waiters: Array<Promise<void>> = [];
    for (let i = 1; i <= 4; i += 1) {
      const tid = ThreadId.make(`thread-waiter-${i}`);
      let markAcquired!: () => void;
      acquireSignals.push(
        new Promise<void>((resolve) => {
          markAcquired = resolve;
        }),
      );
      waiters.push(
        routes
          .bindQueued(tid, WRITE_BINDING, makeProxy(), undefined, undefined, { timeoutMs: 5_000 })
          .then((rel) => {
            acquiredOrder.push(tid);
            queuedReleases.push(rel);
            markAcquired();
          }),
      );
    }
    expect(routes.writeLockQueueDepth(REMOTE_PROJECT)).toBe(4);

    // 5th waiter exceeds default cap of 4 and is rejected immediately.
    await expect(
      routes.bindQueued(
        ThreadId.make("thread-overflow"),
        WRITE_BINDING,
        makeProxy(),
        undefined,
        undefined,
        {
          timeoutMs: 5_000,
        },
      ),
    ).rejects.toThrow(REMOTE_WRITE_LOCK_QUEUE_FULL_MESSAGE);

    // Parent-child Write-Lease Handoff bypasses the FIFO queue with strict priority!
    const child = ThreadId.make("thread-child-handoff");
    const releaseChild = await routes.bindQueued(
      child,
      WRITE_BINDING,
      makeProxy(),
      undefined,
      { parentThreadId: t0 },
      { timeoutMs: 5_000 },
    );
    expect(routes.isWriteHandedOff(t0)).toBe(true);
    expect(routes.holdsWriteLock(child)).toBe(true);
    expect(routes.writeLockQueueDepth(REMOTE_PROJECT)).toBe(4);
    // Returning child handoff hands the lease back to parent t0 (still does NOT wake FIFO waiters yet).
    releaseChild();
    expect(routes.holdsWriteLock(t0)).toBe(true);
    expect(acquiredOrder).toEqual([]);

    // Releasing holder t0 atomically reserves lock for waiter-1: an intrusive synchronous bind cannot jump the line!
    releaseHolder();
    expect(() =>
      routes.bind(ThreadId.make("thread-line-jumper"), WRITE_BINDING, makeProxy()),
    ).toThrow("Remote workspace busy");
    await acquireSignals[0];
    expect(acquiredOrder).toEqual(["thread-waiter-1"]);
    queuedReleases.shift()?.();
    await acquireSignals[1];
    expect(acquiredOrder).toEqual(["thread-waiter-1", "thread-waiter-2"]);
    queuedReleases.shift()?.();
    await acquireSignals[2];
    expect(acquiredOrder).toEqual(["thread-waiter-1", "thread-waiter-2", "thread-waiter-3"]);
    queuedReleases.shift()?.();
    await Promise.all(waiters);
    expect(acquiredOrder).toEqual([
      "thread-waiter-1",
      "thread-waiter-2",
      "thread-waiter-3",
      "thread-waiter-4",
    ]);
    queuedReleases.shift()?.();
    expect(routes.writeLockQueueDepth(REMOTE_PROJECT)).toBe(0);

    // Aborting the reserved FIFO head relays wakeup to the next waiter immediately.
    const holderRelay = routes.bind(
      ThreadId.make("thread-holder-relay"),
      WRITE_BINDING,
      makeProxy(),
    );
    const acHead = new AbortController();
    const headWait = routes.bindQueued(
      ThreadId.make("thread-head-abort"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      undefined,
      { timeoutMs: 5_000, signal: acHead.signal },
    );
    const secondWait = routes.bindQueued(
      ThreadId.make("thread-second-relay"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      undefined,
      { timeoutMs: 5_000 },
    );
    holderRelay();
    acHead.abort();
    await expect(headWait).rejects.toThrow(REMOTE_WRITE_LOCK_CANCELLED_MESSAGE);
    const releaseSecond = await secondWait;
    expect(routes.holdsWriteLock(ThreadId.make("thread-second-relay"))).toBe(true);
    releaseSecond();

    // Timeout & AbortSignal cancellation clean up waiters without leaking queue slots.
    const holder2 = routes.bind(ThreadId.make("thread-holder-2"), WRITE_BINDING, makeProxy());
    const ac = new AbortController();
    const abortedWait = routes.bindQueued(
      ThreadId.make("thread-aborted"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      undefined,
      { timeoutMs: 5_000, signal: ac.signal },
    );
    const timedOutWait = routes.bindQueued(
      ThreadId.make("thread-timeout"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      undefined,
      { timeoutMs: 25 },
    );
    expect(routes.writeLockQueueDepth(REMOTE_PROJECT)).toBe(2);
    ac.abort();
    await expect(abortedWait).rejects.toThrow(REMOTE_WRITE_LOCK_CANCELLED_MESSAGE);
    await expect(timedOutWait).rejects.toThrow(REMOTE_WRITE_LOCK_TIMEOUT_MESSAGE);
    expect(routes.writeLockQueueDepth(REMOTE_PROJECT)).toBe(0);
    holder2();
  });

  it("negotiates managed_worktrees for isolation='remote_worktree' with independent write locks and exit cleanup", async () => {
    const projects = { [PROJECT_ID]: WRITE_BINDING };
    const cwd = `/tmp/.zxcz-remote/${PROJECT_ID}`;

    // Legacy runner (managedWorktreesSupported=false) fails closed on selectBinding & bind.
    expect(() =>
      selectBinding(projects, PROJECT_ID, PROJECT_ID, cwd, false, {
        isolation: "remote_worktree",
        managedWorktreesSupported: false,
      }),
    ).toThrow(REMOTE_MANAGED_WORKTREES_UNSUPPORTED_MESSAGE);

    // Capable runner grants write access to remote_worktree child.
    const childBinding = selectBinding(projects, PROJECT_ID, PROJECT_ID, cwd, false, {
      isolation: "remote_worktree",
      managedWorktreesSupported: true,
    });
    expect(childBinding?.access).toBe("write");

    const routes = new RemoteRoutes();
    const parentThread = ThreadId.make("thread-parent-wt");
    const childA = ThreadId.make("thread-child-wt-a");
    const childB = ThreadId.make("thread-child-wt-b");
    const cleanedUp: string[] = [];

    const releaseParent = routes.bind(parentThread, WRITE_BINDING, makeProxy());
    expect(() =>
      routes.bind(childA, WRITE_BINDING, makeProxy(), undefined, {
        parentThreadId: parentThread,
        isolation: "remote_worktree",
        managedWorktreesSupported: false,
        worktreeId: "wt_child_a",
      }),
    ).toThrow(REMOTE_MANAGED_WORKTREES_UNSUPPORTED_MESSAGE);

    // Parallel writable children get independent worktree write locks alongside parent!
    const releaseA = routes.bind(childA, WRITE_BINDING, makeProxy(), undefined, {
      parentThreadId: parentThread,
      isolation: "remote_worktree",
      managedWorktreesSupported: true,
      worktreeId: "wt_child_a",
      onWorktreeCleanup: (id) => {
        cleanedUp.push(id);
      },
    });
    const releaseB = routes.bind(childB, WRITE_BINDING, makeProxy(), undefined, {
      parentThreadId: parentThread,
      isolation: "remote_worktree",
      managedWorktreesSupported: true,
      worktreeId: "wt_child_b",
      onWorktreeCleanup: (id) => {
        cleanedUp.push(id);
      },
    });
    expect(routes.holdsWriteLock(parentThread)).toBe(true);
    expect(routes.holdsWriteLock(childA)).toBe(true);
    expect(routes.holdsWriteLock(childB)).toBe(true);

    // Same worktreeId is still mutually exclusive.
    expect(() =>
      routes.bind(ThreadId.make("thread-child-wt-dup"), WRITE_BINDING, makeProxy(), undefined, {
        isolation: "remote_worktree",
        managedWorktreesSupported: true,
        worktreeId: "wt_child_a",
      }),
    ).toThrow("Remote workspace busy");

    releaseA();
    releaseA(); // Idempotent: cleanup runs once.
    releaseB();
    releaseParent();
    expect(cleanedUp).toEqual(["wt_child_a", "wt_child_b"]);

    // Async worktree cleanup seals the worktree lockKey until cleanup settles.
    let finishAsyncCleanup!: () => void;
    const cleanupPromise = new Promise<void>((resolve) => {
      finishAsyncCleanup = resolve;
    });
    const releaseAsyncWt = routes.bind(
      ThreadId.make("thread-wt-async"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      {
        isolation: "remote_worktree",
        managedWorktreesSupported: true,
        worktreeId: "wt_async_seal",
        onWorktreeCleanup: () => cleanupPromise,
      },
    );
    releaseAsyncWt();
    // Sealed while async cleanup is in flight.
    expect(() =>
      routes.bind(ThreadId.make("thread-wt-reuse"), WRITE_BINDING, makeProxy(), undefined, {
        isolation: "remote_worktree",
        managedWorktreesSupported: true,
        worktreeId: "wt_async_seal",
      }),
    ).toThrow("Remote workspace busy");
    finishAsyncCleanup();
    await cleanupPromise;
    await Promise.resolve();
    const releaseReused = routes.bind(
      ThreadId.make("thread-wt-reuse"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      {
        isolation: "remote_worktree",
        managedWorktreesSupported: true,
        worktreeId: "wt_async_seal",
      },
    );
    releaseReused();
  });
});
