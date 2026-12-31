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
  deleteRemoteCheckpointsOlderThanIfRemote,
  isIndeterminateRemoteCheckpointError,
  parseZxczExperimentalCapabilities,
  prepareRemoteManagedWorktreeIfRemote,
  probeRemoteCheckpointsSupportedIfRemote,
  probeRemoteManagedWorktreesSupportedIfRemote,
  REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE,
  REMOTE_ROLLBACK_ACTIVE_JOBS_MESSAGE,
  REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
  REMOTE_ROLLBACK_WRITE_LOCK_REQUIRED_MESSAGE,
  removeRemoteManagedWorktreeIfRemote,
  restoreRemoteCheckpointIfRemote,
  toRemoteCheckpointTurnId,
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
  handler: (
    method: string,
    params: Record<string, unknown>,
  ) => { output?: unknown; error?: string },
  options: {
    readonly remoteCheckpoints?: boolean;
    readonly managedWorktrees?: boolean;
    readonly tools?: ReadonlyArray<string>;
  } = {},
): typeof fetch {
  // Real zxcz-runner PR #51 deliberately omits Hub internal zxcz/* RPCs from supported_tools.
  const tools = options.tools ?? ["read_files", "get_git_status"];
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: string | number;
      method?: string;
      params?: Record<string, unknown>;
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
    if (body.method?.startsWith("zxcz/")) {
      const res = handler(body.method, body.params ?? {});
      const success = res.error === undefined;
      return jsonResp({
        success,
        output: res.output ?? {},
        error: res.error ?? null,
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
    // Strict contract: non-canonical aliases must not be accepted.
    expect(
      parseZxczExperimentalCapabilities({
        capabilities: {
          experimental: { "zxcz-v1": { remote_checkpoints: true, remote_worktree: true } },
        },
      }),
    ).toEqual({ remoteCheckpoints: false, managedWorktrees: false });
    expect(parseZxczExperimentalCapabilities({})).toEqual({
      remoteCheckpoints: false,
      managedWorktrees: false,
    });
    expect(supportsManagedRemoteWorktrees({ managedWorktrees: true })).toBe(true);
    expect(supportsManagedRemoteWorktrees({ managedWorktrees: false })).toBe(false);
    expect(toRemoteCheckpointTurnId("cp_1")).toBe("cp_1");
    expect(toRemoteCheckpointTurnId("checkpoint:scope:1")).toMatch(/^cp-[0-9a-f]{40}$/);
  });

  effectIt.effect(
    "fails closed on legacy runners without remote_checkpoints capability and succeeds via top-level zxcz/* JSON-RPC when advertised",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeRemoteFixture("write");
        const seenCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
        const legacyTransport = makeCheckpointMcpTransport(
          (method, params) => {
            seenCalls.push({ method, params });
            return { output: {} };
          },
          { remoteCheckpoints: false, managedWorktrees: false },
        );

        yield* Effect.gen(function* () {
          const probeLegacy = yield* probeRemoteCheckpointsSupportedIfRemote(fixture.placeholder, {
            transport: legacyTransport,
            enableSessionPool: false,
          });
          expect(probeLegacy).toBe(false);

          const probeWtLegacy = yield* probeRemoteManagedWorktreesSupportedIfRemote(
            fixture.placeholder,
            { transport: legacyTransport, enableSessionPool: false },
          );
          expect(probeWtLegacy).toBe(false);

          const captureErr = yield* Effect.flip(
            captureRemoteCheckpointIfRemote(
              { cwd: fixture.placeholder, threadId: "t1", checkpointId: "cp_1" },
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

          // Capable runner succeeds via top-level zxcz/* JSON-RPC even though supported_tools omits them.
          const treeOid = "a".repeat(40);
          const commitOid = "b".repeat(40);
          const capableTransport = makeCheckpointMcpTransport(
            (method, params) => {
              seenCalls.push({ method, params });
              if (method === "zxcz/capture_checkpoint") {
                return {
                  output: {
                    project: params.project,
                    turn_id: params.turn_id,
                    ref_name: `refs/zxcz/checkpoints/demo/${String(params.turn_id)}`,
                    tree_oid: treeOid,
                    commit_oid: commitOid,
                  },
                };
              }
              if (method === "zxcz/restore_checkpoint") {
                return {
                  output: {
                    project: params.project,
                    turn_id: params.turn_id,
                    restored: true,
                  },
                };
              }
              if (method === "zxcz/delete_checkpoints") {
                return { output: { deleted_count: 2, kept_count: 1 } };
              }
              if (method === "zxcz/prepare_managed_worktree") {
                return {
                  output: { id: "agent:seattle:wt-child-1", path: "/srv/worktrees/wt-child-1" },
                };
              }
              if (method === "zxcz/remove_managed_worktree") {
                return { output: { removed: true } };
              }
              return { output: {} };
            },
            { remoteCheckpoints: true, managedWorktrees: true },
          );

          const probeCapable = yield* probeRemoteCheckpointsSupportedIfRemote(fixture.placeholder, {
            transport: capableTransport,
            enableSessionPool: false,
          });
          expect(probeCapable).toBe(true);

          const captured = yield* captureRemoteCheckpointIfRemote(
            { cwd: fixture.placeholder, threadId: "t1", checkpointId: "cp:turn:1" },
            { transport: capableTransport, enableSessionPool: false },
          );
          const expectedTurnId = toRemoteCheckpointTurnId("cp:turn:1");
          expect(captured).toEqual({
            checkpointId: "cp:turn:1",
            turnId: expectedTurnId,
            treeOid,
            commitOid,
            refName: `refs/zxcz/checkpoints/demo/${expectedTurnId}`,
          });

          const restored = yield* restoreRemoteCheckpointIfRemote(
            {
              cwd: fixture.placeholder,
              threadId: "t1",
              checkpointId: "cp:turn:1",
              hasActiveRemoteJobs: false,
              holdsWriteLock: true,
            },
            { transport: capableTransport, enableSessionPool: false },
          );
          expect(restored).toEqual({
            checkpointId: "cp:turn:1",
            turnId: expectedTurnId,
            restored: true,
          });

          const pruned = yield* deleteRemoteCheckpointsOlderThanIfRemote(
            { cwd: fixture.placeholder, keepNewerThanUnix: 1_700_000_000 },
            { transport: capableTransport, enableSessionPool: false },
          );
          expect(pruned).toEqual({ deletedCount: 2, keptCount: 1 });

          const preparedWt = yield* prepareRemoteManagedWorktreeIfRemote(
            { cwd: fixture.placeholder },
            { transport: capableTransport, enableSessionPool: false },
          );
          expect(preparedWt).toEqual({
            remoteProjectId: "agent:seattle:wt-child-1",
            path: "/srv/worktrees/wt-child-1",
          });
          const prepareCall = seenCalls.find((c) => c.method === "zxcz/prepare_managed_worktree");
          expect(prepareCall?.params).toEqual({
            client_id: "seattle",
            project: REMOTE_PROJECT,
          });
          expect(Object.hasOwn(prepareCall?.params ?? {}, "path")).toBe(false);

          const removedWt = yield* removeRemoteManagedWorktreeIfRemote(
            { cwd: fixture.placeholder, worktreeProjectId: "agent:seattle:wt-child-1" },
            { transport: capableTransport, enableSessionPool: false },
          );
          expect(removedWt).toEqual({ removed: true });

          expect(seenCalls.map((c) => c.method)).toEqual([
            "zxcz/capture_checkpoint",
            "zxcz/restore_checkpoint",
            "zxcz/delete_checkpoints",
            "zxcz/prepare_managed_worktree",
            "zxcz/remove_managed_worktree",
          ]);

          // Missing explicit restored: true or mismatched turn_id fails closed.
          const unconfirmedRestoreTransport = makeCheckpointMcpTransport(
            () => ({ output: { turn_id: "cp_1" } }),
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
            () => ({ output: { turn_id: "cp_other", restored: true } }),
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

          // Strict turn_id equality: whitespace-padded turn_id must be rejected.
          const paddedTurnIdTransport = makeCheckpointMcpTransport(
            () => ({ output: { turn_id: " cp_1 ", restored: true } }),
            { remoteCheckpoints: true },
          );
          const paddedErr = yield* Effect.flip(
            restoreRemoteCheckpointIfRemote(
              {
                cwd: fixture.placeholder,
                threadId: "t1",
                checkpointId: "cp_1",
                hasActiveRemoteJobs: false,
                holdsWriteLock: true,
              },
              { transport: paddedTurnIdTransport, enableSessionPool: false },
            ),
          );
          expect(paddedErr.detail).toContain("target mismatch");

          // P2-5: capture_checkpoint response missing turn_id fails closed.
          const missingCaptureTurnIdTransport = makeCheckpointMcpTransport(
            () => ({ output: { tree_oid: treeOid, commit_oid: commitOid } }),
            { remoteCheckpoints: true },
          );
          const missingCaptureTurnErr = yield* Effect.flip(
            captureRemoteCheckpointIfRemote(
              { cwd: fixture.placeholder, threadId: "t1", checkpointId: "cp_1" },
              { transport: missingCaptureTurnIdTransport, enableSessionPool: false },
            ),
          );
          expect(missingCaptureTurnErr.detail).toContain("target mismatch");

          // P1-2: network disconnect during restore_checkpoint (without 'timeout' in message) is marked indeterminate,
          // while explicit runner `state_changed: false` is NOT indeterminate.
          const disconnectTransport = (async (
            _input: string | URL | Request,
            init?: RequestInit,
          ) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              id?: string | number;
              method?: string;
            };
            if (body.method === "initialize") {
              return new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id ?? 1,
                  result: {
                    protocolVersion: "2025-03-26",
                    capabilities: {
                      experimental: {
                        zxcz: {
                          surface: "zxcz-v1",
                          current_admission_seq: 1,
                          supported_tools: ["read_files"],
                          git_snapshot: true,
                          remote_checkpoints: true,
                        },
                      },
                    },
                  },
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json", "mcp-session-id": "s" },
                },
              );
            }
            if (body.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            throw new TypeError("socket hang up");
          }) as typeof fetch;
          const disconnectErr = yield* Effect.flip(
            restoreRemoteCheckpointIfRemote(
              {
                cwd: fixture.placeholder,
                threadId: "t1",
                checkpointId: "cp_1",
                hasActiveRemoteJobs: false,
                holdsWriteLock: true,
              },
              { transport: disconnectTransport, enableSessionPool: false },
            ),
          );
          expect(isIndeterminateRemoteCheckpointError(disconnectErr)).toBe(true);

          const unchangedErrTransport = makeCheckpointMcpTransport(
            () => ({
              output: { error_kind: "checkpoint_not_found", state_changed: false },
              error: "not found",
            }),
            { remoteCheckpoints: true },
          );
          const unchangedErr = yield* Effect.flip(
            restoreRemoteCheckpointIfRemote(
              {
                cwd: fixture.placeholder,
                threadId: "t1",
                checkpointId: "cp_1",
                hasActiveRemoteJobs: false,
                holdsWriteLock: true,
              },
              { transport: unchangedErrTransport, enableSessionPool: false },
            ),
          );
          expect(isIndeterminateRemoteCheckpointError(unchangedErr)).toBe(false);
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
          .bindWithQueue(tid, WRITE_BINDING, makeProxy(), undefined, undefined, {
            timeoutMs: 5_000,
          })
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
      routes.bindWithQueue(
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
    const releaseChild = await routes.bindWithQueue(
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

    // Releasing holder t0 atomically reserves lock for waiter-1: neither another thread nor a
    // concurrent synchronous bind from the same threadId can preempt the token-bound reservation!
    releaseHolder();
    expect(() =>
      routes.bind(ThreadId.make("thread-line-jumper"), WRITE_BINDING, makeProxy()),
    ).toThrow("Remote workspace busy");
    expect(() => routes.bind(ThreadId.make("thread-waiter-1"), WRITE_BINDING, makeProxy())).toThrow(
      "Remote workspace busy",
    );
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
    const headWait = routes.bindWithQueue(
      ThreadId.make("thread-head-abort"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      undefined,
      { timeoutMs: 5_000, signal: acHead.signal },
    );
    const secondWait = routes.bindWithQueue(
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
    const abortedWait = routes.bindWithQueue(
      ThreadId.make("thread-aborted"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      undefined,
      { timeoutMs: 5_000, signal: ac.signal },
    );
    const timedOutWait = routes.bindWithQueue(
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

    // Same-thread rollback pin prevents mid-rollback lock release and child handoff.
    const pinnedThread = ThreadId.make("thread-rollback-pinned");
    const releasePinnedRoute = routes.bind(pinnedThread, WRITE_BINDING, makeProxy());
    const releaseRollbackPin = routes.acquireRollbackWriteLock(pinnedThread, WRITE_BINDING);
    // Child handoff is blocked while rollback pin is active.
    expect(() =>
      routes.bind(ThreadId.make("thread-pinned-child"), WRITE_BINDING, makeProxy(), undefined, {
        parentThreadId: pinnedThread,
      }),
    ).toThrow("Remote workspace busy");
    // Releasing the route mid-rollback keeps the write lock held until the rollback pin releases.
    releasePinnedRoute();
    expect(() =>
      routes.bind(ThreadId.make("thread-mid-rollback-intruder"), WRITE_BINDING, makeProxy()),
    ).toThrow("Remote workspace busy");
    releaseRollbackPin();
    // Now the lock is cleanly released.
    const releaseAfterPin = routes.bind(
      ThreadId.make("thread-after-pin"),
      WRITE_BINDING,
      makeProxy(),
    );
    releaseAfterPin();

    // P1-1: pinForCheckpointCapture prevents queued writer #2 from taking over before capture completes.
    const capThread1 = ThreadId.make("thread-capture-pin-1");
    const capThread2 = ThreadId.make("thread-capture-pin-2");
    const releaseCap1 = routes.bind(capThread1, WRITE_BINDING, makeProxy());
    let cap2Acquired = false;
    const cap2Wait = routes
      .bindWithQueue(capThread2, WRITE_BINDING, makeProxy(), undefined, undefined, {
        timeoutMs: 5_000,
      })
      .then((rel) => {
        cap2Acquired = true;
        return rel;
      });
    routes.pinForCheckpointCapture(capThread1, 5_000);
    releaseCap1();
    await Promise.resolve();
    expect(cap2Acquired).toBe(false);
    // Same-thread re-entry from pending entry is also blocked while capture pin is active.
    expect(() => routes.bind(capThread1, WRITE_BINDING, makeProxy())).toThrow(
      "Remote workspace busy",
    );
    routes.releaseCheckpointCapturePin(capThread1);
    const releaseCap2 = await cap2Wait;
    expect(cap2Acquired).toBe(true);
    releaseCap2();

    // P2-4: failed managed worktree cleanup is retained for reconcileThread retry even with zero jobs.
    const wtRetryThread = ThreadId.make("thread-wt-cleanup-retry");
    let cleanupAttempts = 0;
    const cleanupUnbound = routes.registerPendingWorktreeCleanup(
      wtRetryThread,
      WRITE_BINDING,
      "agent:seattle:wt-retry-1",
      {
        worktreeRemotePath: "/srv/worktrees/wt-retry-1",
        onWorktreeCleanup: async () => {
          cleanupAttempts += 1;
          if (cleanupAttempts === 1) {
            throw new Error("transient runner error");
          }
        },
      },
    );
    await cleanupUnbound();
    expect(cleanupAttempts).toBe(1);
    expect(routes.needsReconcile(wtRetryThread)).toBe(true);
    const reconciled = await routes.reconcileThread(wtRetryThread);
    expect(reconciled.confirmed).toBe(true);
    expect(cleanupAttempts).toBe(2);
    expect(routes.needsReconcile(wtRetryThread)).toBe(false);

    // Indeterminate rollback marks thread needsReconcile and holds the write lock.
    const indetThread = ThreadId.make("thread-indet");
    routes.markRollbackIndeterminate(indetThread, WRITE_BINDING);
    expect(routes.needsReconcile(indetThread)).toBe(true);
    expect(() =>
      routes.bind(ThreadId.make("thread-after-indet"), WRITE_BINDING, makeProxy()),
    ).toThrow(/unsettled|busy/i);

    // NaN constructor/timeout options safely fall back to finite defaults.
    const routesNaN = new RemoteRoutes({ maxWriteLockQueueSize: Number.NaN });
    const releaseNaNHolder = routesNaN.bind(
      ThreadId.make("thread-nan-holder"),
      WRITE_BINDING,
      makeProxy(),
    );
    const waitNaN = routesNaN.bindWithQueue(
      ThreadId.make("thread-nan-waiter"),
      WRITE_BINDING,
      makeProxy(),
      undefined,
      undefined,
      { timeoutMs: Number.NaN },
    );
    releaseNaNHolder();
    const releaseNaNWaiter = await waitNaN;
    releaseNaNWaiter();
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

    // Parallel writable children get independent worktree write locks keyed by registered worktreeProjectId.
    const releaseA = routes.bind(childA, WRITE_BINDING, makeProxy(), undefined, {
      parentThreadId: parentThread,
      isolation: "remote_worktree",
      managedWorktreesSupported: true,
      worktreeProjectId: "agent:seattle:wt_child_a",
      onWorktreeCleanup: (id) => {
        cleanedUp.push(id);
      },
    });
    const releaseB = routes.bind(childB, WRITE_BINDING, makeProxy(), undefined, {
      parentThreadId: parentThread,
      isolation: "remote_worktree",
      managedWorktreesSupported: true,
      worktreeProjectId: "agent:seattle:wt_child_b",
      onWorktreeCleanup: (id) => {
        cleanedUp.push(id);
      },
    });
    expect(routes.holdsWriteLock(parentThread)).toBe(true);
    expect(routes.holdsWriteLock(childA)).toBe(true);
    expect(routes.holdsWriteLock(childB)).toBe(true);
    expect(routes.getWriterLockHolder(childA)).toBe(childA);
    expect(routes.activeBinding(childA)?.remoteProject).toBe("agent:seattle:wt_child_a");

    // Same worktreeProjectId is still mutually exclusive.
    expect(() =>
      routes.bind(ThreadId.make("thread-child-wt-dup"), WRITE_BINDING, makeProxy(), undefined, {
        isolation: "remote_worktree",
        managedWorktreesSupported: true,
        worktreeProjectId: "agent:seattle:wt_child_a",
      }),
    ).toThrow("Remote workspace busy");

    // Parent-to-child handoff on the same managed worktree defers cleanup until the LAST holder exits!
    const grandChildA = ThreadId.make("thread-grandchild-wt-a");
    const releaseGrandChildA = routes.bind(grandChildA, WRITE_BINDING, makeProxy(), undefined, {
      parentThreadId: childA,
      isolation: "remote_worktree",
      managedWorktreesSupported: true,
      worktreeProjectId: "agent:seattle:wt_child_a",
    });
    expect(routes.getWriterLockHolder(grandChildA)).toBe(grandChildA);
    // Parent childA releases while grandChildA still holds worktree -> must NOT clean up yet!
    releaseA();
    expect(cleanedUp).toEqual([]);
    // Now grandChildA (the last holder) releases -> cleanup fires once!
    releaseGrandChildA();
    expect(cleanedUp).toEqual(["agent:seattle:wt_child_a"]);

    releaseB();
    releaseParent();
    expect(cleanedUp).toEqual(["agent:seattle:wt_child_a", "agent:seattle:wt_child_b"]);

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
