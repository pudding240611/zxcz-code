import { describe, expect, it } from "vite-plus/test";
import {
  beginRemoteWrite,
  endRemoteWrite,
  invalidateRemoteGitCacheForProject,
  runCachedRemoteGitRead,
} from "./RemoteGitCache.ts";

function makeTransientError(message: string): Error {
  return Object.assign(new Error(message), { transient: true });
}

const isTransient = (err: unknown): boolean =>
  err instanceof Error && (err as { transient?: boolean }).transient === true;

function makeTransportTag(): typeof fetch {
  return (() => {
    throw new Error("unused");
  }) as unknown as typeof fetch;
}

describe("RemoteGitCache transient error backoff", () => {
  it("backs off exponentially across sibling keys and resets after success or quiet window", async () => {
    const transport = makeTransportTag();
    const mcpEndpoint = "https://runner.example.test/mcp";
    const remoteProject = "seattle-renewal-radar";
    let nowMs = 1_000;
    const now = () => nowMs;
    let calls = 0;

    const failRead = (cacheKey: string, message: string) =>
      runCachedRemoteGitRead({
        transport,
        mcpEndpoint,
        remoteProject,
        cacheKey,
        callerSignal: new AbortController().signal,
        isTransientError: isTransient,
        now,
        run: async () => {
          calls += 1;
          throw makeTransientError(message);
        },
      });

    // 1st failure -> 2_000ms backoff (until 3_000)
    await expect(failRead("localStatus", "503 #1")).rejects.toThrow("503 #1");
    expect(calls).toBe(1);

    // Sibling key within backoff window fails fast without touching network.
    nowMs = 2_500;
    await expect(failRead("diffPreview", "should-not-run")).rejects.toThrow("503 #1");
    expect(calls).toBe(1);

    // At 3_000ms backoff expires -> 2nd failure -> 4_000ms backoff (until 7_000)
    nowMs = 3_000;
    await expect(failRead("localStatus", "503 #2")).rejects.toThrow("503 #2");
    expect(calls).toBe(2);

    nowMs = 6_999;
    await expect(failRead("branchStatus", "should-not-run")).rejects.toThrow("503 #2");
    expect(calls).toBe(2);

    // 3rd failure -> 8_000ms (until 15_000); 4th -> 15_000ms cap (until 30_000)
    nowMs = 7_000;
    await expect(failRead("localStatus", "503 #3")).rejects.toThrow("503 #3");
    expect(calls).toBe(3);

    nowMs = 15_000;
    await expect(failRead("localStatus", "503 #4")).rejects.toThrow("503 #4");
    expect(calls).toBe(4);

    nowMs = 29_999;
    await expect(failRead("localStatus", "should-not-run")).rejects.toThrow("503 #4");
    expect(calls).toBe(4);

    // Sustained quiet window (>60s since last failure) resets streak back to 2_000ms.
    nowMs = 80_000;
    await expect(failRead("localStatus", "503 #5")).rejects.toThrow("503 #5");
    expect(calls).toBe(5);

    nowMs = 81_999;
    await expect(failRead("localStatus", "should-not-run")).rejects.toThrow("503 #5");
    expect(calls).toBe(5);

    // Successful read at 82_000ms clears backoff and caches value.
    nowMs = 82_000;
    const recovered = await runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "localStatus",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        return { ok: true };
      },
    });
    expect(recovered).toEqual({ ok: true });
    expect(calls).toBe(6);
  });

  it("does not double-increment backoff when concurrent sibling in-flight reads fail together", async () => {
    const transport = makeTransportTag();
    const mcpEndpoint = "https://runner.example.test/mcp";
    const remoteProject = "parallel-fail";
    let nowMs = 1_000;
    const now = () => nowMs;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;

    const p1 = runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "localStatus",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        await gate;
        throw makeTransientError("timeout A");
      },
    });
    const p2 = runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "diffPreview",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        await gate;
        throw makeTransientError("timeout B");
      },
    });

    release();
    await expect(p1).rejects.toThrow("timeout A");
    await expect(p2).rejects.toThrow("timeout B");
    expect(calls).toBe(2);

    // Backoff should be 2_000ms (single failure streak), NOT 4_000ms.
    nowMs = 3_000;
    const ok = await runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "localStatus",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        return "recovered";
      },
    });
    expect(ok).toBe("recovered");
    expect(calls).toBe(3);
  });

  it("immediately clears backoff on explicit invalidation or remote write and never backs off non-transient errors", async () => {
    const transport = makeTransportTag();
    const mcpEndpoint = "https://runner.example.test/mcp";
    const remoteProject = "mac-vscode-project";
    const nowMs = 1_000;
    const now = () => nowMs;
    let calls = 0;

    // Non-transient error does not trigger backoff.
    await expect(
      runCachedRemoteGitRead({
        transport,
        mcpEndpoint,
        remoteProject,
        cacheKey: "diffPreview",
        callerSignal: new AbortController().signal,
        isTransientError: isTransient,
        now,
        run: async () => {
          calls += 1;
          throw new Error("tool validation error");
        },
      }),
    ).rejects.toThrow("tool validation error");
    expect(calls).toBe(1);

    await expect(
      runCachedRemoteGitRead({
        transport,
        mcpEndpoint,
        remoteProject,
        cacheKey: "diffPreview",
        callerSignal: new AbortController().signal,
        isTransientError: isTransient,
        now,
        run: async () => {
          calls += 1;
          throw makeTransientError("502 bad gateway");
        },
      }),
    ).rejects.toThrow("502 bad gateway");
    expect(calls).toBe(2);

    // Explicit refresh invalidation clears backoff immediately at the same timestamp.
    invalidateRemoteGitCacheForProject(transport, mcpEndpoint, remoteProject);
    const afterInvalidate = await runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "diffPreview",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        return "fresh-after-invalidate";
      },
    });
    expect(afterInvalidate).toBe("fresh-after-invalidate");
    expect(calls).toBe(3);

    // Trigger backoff again, then run a remote write -> backoff clears immediately.
    invalidateRemoteGitCacheForProject(transport, mcpEndpoint, remoteProject);
    await expect(
      runCachedRemoteGitRead({
        transport,
        mcpEndpoint,
        remoteProject,
        cacheKey: "localStatus",
        callerSignal: new AbortController().signal,
        isTransientError: isTransient,
        now,
        run: async () => {
          calls += 1;
          throw makeTransientError("503 unavailable");
        },
      }),
    ).rejects.toThrow("503 unavailable");
    expect(calls).toBe(4);

    beginRemoteWrite(transport, mcpEndpoint, remoteProject);
    endRemoteWrite(transport, mcpEndpoint, remoteProject);
    const afterWrite = await runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "localStatus",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        return "fresh-after-write";
      },
    });
    expect(afterWrite).toBe("fresh-after-write");
    expect(calls).toBe(5);
  });

  it("serves valid cached entries and joins in-flight reads during sibling backoff, and isolates backoff by credential", async () => {
    const transport = makeTransportTag();
    const mcpEndpoint = "https://runner.example.test/mcp";
    const remoteProject = "mac-vscode-project";
    const nowMs = 1_000;
    const now = () => nowMs;
    let calls = 0;

    // 1. Populate valid TTL cache for sub-repo A under token-1.
    const cachedA = await runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "subRepoA",
      credentialKey: "token-1",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        return { repo: "A" };
      },
    });
    expect(cachedA).toEqual({ repo: "A" });
    expect(calls).toBe(1);

    // 2. Start an in-flight read for sub-repo C under token-1.
    let releaseC!: () => void;
    const gateC = new Promise<void>((resolve) => {
      releaseC = resolve;
    });
    const inFlightC = runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "subRepoC",
      credentialKey: "token-1",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        await gateC;
        return { repo: "C" };
      },
    });

    // 3. Sub-repo B fails with transient error -> triggers backoff for token-1.
    await expect(
      runCachedRemoteGitRead({
        transport,
        mcpEndpoint,
        remoteProject,
        cacheKey: "subRepoB",
        credentialKey: "token-1",
        callerSignal: new AbortController().signal,
        isTransientError: isTransient,
        now,
        run: async () => {
          calls += 1;
          throw makeTransientError("503 subRepoB");
        },
      }),
    ).rejects.toThrow("503 subRepoB");
    expect(calls).toBe(3);

    // 4. Valid cached sub-repo A still hits cache during token-1 backoff.
    const stillCachedA = await runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "subRepoA",
      credentialKey: "token-1",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        return { repo: "should-not-run" };
      },
    });
    expect(stillCachedA).toEqual({ repo: "A" });
    expect(calls).toBe(3);

    // 5. Second caller for already in-flight sub-repo C joins the in-flight request.
    const joinedC = runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "subRepoC",
      credentialKey: "token-1",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        return { repo: "should-not-run" };
      },
    });

    // 6. Rotated credential token-2 is NOT blocked by token-1's backoff.
    const rotated = await runCachedRemoteGitRead({
      transport,
      mcpEndpoint,
      remoteProject,
      cacheKey: "subRepoB-token2",
      credentialKey: "token-2",
      callerSignal: new AbortController().signal,
      isTransientError: isTransient,
      now,
      run: async () => {
        calls += 1;
        return { repo: "B-token2" };
      },
    });
    expect(rotated).toEqual({ repo: "B-token2" });
    expect(calls).toBe(4);

    releaseC();
    await expect(inFlightC).resolves.toEqual({ repo: "C" });
    await expect(joinedC).resolves.toEqual({ repo: "C" });
  });
});
