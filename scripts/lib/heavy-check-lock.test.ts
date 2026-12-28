import { describe, expect, it } from "@effect/vitest";

import {
  HEAVY_CHECK_LOCK_ENV,
  HEAVY_CHECK_LOCK_HELD_ENV,
  planHeavyCheckLock,
} from "./heavy-check-lock.ts";

const base = { platform: "linux", uid: 1005, hasFlock: true } as const;

describe("planHeavyCheckLock", () => {
  it("shares one per-user lock across worktrees", () => {
    expect(planHeavyCheckLock({ ...base, env: {} })).toEqual({
      kind: "lock",
      path: "/tmp/zxcz-heavy-checks-1005.lock",
    });
  });

  it("ignores a per-process TMPDIR so every worktree shares the lock", () => {
    expect(planHeavyCheckLock({ ...base, env: { TMPDIR: "/tmp/worktree-a/tmp" } })).toEqual({
      kind: "lock",
      path: "/tmp/zxcz-heavy-checks-1005.lock",
    });
  });

  it("runs nested checks inside the held lock instead of deadlocking", () => {
    expect(planHeavyCheckLock({ ...base, env: { [HEAVY_CHECK_LOCK_HELD_ENV]: "1" } })).toEqual({
      kind: "skip",
      reason: "held",
    });
  });

  it("honors an explicit path or opt-out", () => {
    expect(planHeavyCheckLock({ ...base, env: { [HEAVY_CHECK_LOCK_ENV]: "/x/y.lock" } })).toEqual({
      kind: "lock",
      path: "/x/y.lock",
    });
    expect(planHeavyCheckLock({ ...base, env: { [HEAVY_CHECK_LOCK_ENV]: "off" } })).toEqual({
      kind: "skip",
      reason: "disabled",
    });
  });

  it("reads ZXCZ_HEAVY_CHECK_LOCK* and ignores legacy T3CODE_HEAVY_CHECK_LOCK*", () => {
    expect(planHeavyCheckLock({ ...base, env: { T3CODE_HEAVY_CHECK_LOCK_HELD: "1" } })).toEqual({
      kind: "lock",
      path: "/tmp/zxcz-heavy-checks-1005.lock",
    });
    expect(
      planHeavyCheckLock({
        ...base,
        env: { ZXCZ_HEAVY_CHECK_LOCK: "/new.lock", T3CODE_HEAVY_CHECK_LOCK: "/old.lock" },
      }),
    ).toEqual({ kind: "lock", path: "/new.lock" });
    expect(
      planHeavyCheckLock({
        ...base,
        env: { ZXCZ_HEAVY_CHECK_LOCK: " \t ", T3CODE_HEAVY_CHECK_LOCK: "/old.lock" },
      }),
    ).toEqual({ kind: "lock", path: "/tmp/zxcz-heavy-checks-1005.lock" });
  });

  it("runs unlocked where flock is unavailable", () => {
    expect(planHeavyCheckLock({ ...base, env: {}, hasFlock: false })).toEqual({
      kind: "skip",
      reason: "unsupported",
    });
    expect(planHeavyCheckLock({ ...base, env: {}, platform: "win32" })).toEqual({
      kind: "skip",
      reason: "unsupported",
    });
  });
});
