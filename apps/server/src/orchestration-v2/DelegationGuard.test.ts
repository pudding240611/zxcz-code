import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";

import {
  DEFAULT_DELEGATION_STRIKE_LIMIT,
  DEFAULT_DELEGATION_STRIKE_WINDOW_MS,
  detectDelegationWaitCycle,
  evaluateDelegationProviderIsolation,
  evaluateDelegationStrikeBreaker,
} from "./DelegationGuard.ts";

const tid = (raw: string) => ThreadId.make(raw);

describe("DelegationGuard", () => {
  describe("detectDelegationWaitCycle", () => {
    it("detects a direct self-loop", () => {
      const result = detectDelegationWaitCycle({
        waitEdges: new Map(),
        watcherThreadId: tid("A"),
        targetThreadId: tid("A"),
      });
      assert.isTrue(result.detected);
      if (result.detected) {
        assert.equal(result.code, "deadlock_detected");
        assert.deepEqual(result.cycle, [tid("A"), tid("A")]);
      }
    });

    it("detects a 2-node A <-> B wait cycle", () => {
      const waitEdges = new Map<ThreadId, ReadonlySet<ThreadId>>([[tid("B"), new Set([tid("A")])]]);
      const result = detectDelegationWaitCycle({
        waitEdges,
        watcherThreadId: tid("A"),
        targetThreadId: tid("B"),
      });
      assert.isTrue(result.detected);
      if (result.detected) {
        assert.equal(result.code, "deadlock_detected");
        assert.deepEqual(result.cycle, [tid("A"), tid("B"), tid("A")]);
      }
    });

    it("detects a 3-node A -> B -> C -> A wait cycle", () => {
      const waitEdges = new Map<ThreadId, ReadonlySet<ThreadId>>([
        [tid("B"), new Set([tid("C")])],
        [tid("C"), new Set([tid("A")])],
      ]);
      const result = detectDelegationWaitCycle({
        waitEdges,
        watcherThreadId: tid("A"),
        targetThreadId: tid("B"),
      });
      assert.isTrue(result.detected);
      if (result.detected) {
        assert.equal(result.code, "deadlock_detected");
        assert.deepEqual(result.cycle, [tid("A"), tid("B"), tid("C"), tid("A")]);
      }
    });

    it("allows acyclic DAG wait edges", () => {
      const waitEdges = new Map<ThreadId, ReadonlySet<ThreadId>>([
        [tid("A"), new Set([tid("B")])],
        [tid("B"), new Set([tid("C")])],
      ]);
      const result = detectDelegationWaitCycle({
        waitEdges,
        watcherThreadId: tid("A"),
        targetThreadId: tid("C"),
      });
      assert.isFalse(result.detected);
    });
  });

  describe("evaluateDelegationStrikeBreaker", () => {
    const nowMs = 1_700_000_000_000;

    it("does not trip below the 3-strike threshold", () => {
      const result = evaluateDelegationStrikeBreaker({
        outcomes: [
          { status: "failed", updatedAtMs: nowMs - 2_000 },
          { status: "failed", updatedAtMs: nowMs - 1_000 },
        ],
        nowMs,
      });
      assert.isFalse(result.tripped);
      assert.equal(result.consecutiveFailures, 2);
    });

    it("trips when consecutive failures reach the threshold inside the window", () => {
      const result = evaluateDelegationStrikeBreaker({
        outcomes: [
          { status: "failed", updatedAtMs: nowMs - 3_000 },
          { status: "failed", updatedAtMs: nowMs - 2_000 },
          { status: "failed", updatedAtMs: nowMs - 1_000 },
        ],
        nowMs,
      });
      assert.isTrue(result.tripped);
      if (result.tripped) {
        assert.equal(result.code, "delegation_circuit_open");
        assert.equal(result.consecutiveFailures, DEFAULT_DELEGATION_STRIKE_LIMIT);
      }
    });

    it("resets the consecutive failure count after a completed delegation", () => {
      const result = evaluateDelegationStrikeBreaker({
        outcomes: [
          { status: "failed", updatedAtMs: nowMs - 5_000 },
          { status: "failed", updatedAtMs: nowMs - 4_000 },
          { status: "completed", updatedAtMs: nowMs - 3_000 },
          { status: "failed", updatedAtMs: nowMs - 2_000 },
          { status: "failed", updatedAtMs: nowMs - 1_000 },
        ],
        nowMs,
      });
      assert.isFalse(result.tripped);
      assert.equal(result.consecutiveFailures, 2);
    });

    it("ignores failures outside the sliding window and non-terminal entries", () => {
      const result = evaluateDelegationStrikeBreaker({
        outcomes: [
          { status: "failed", updatedAtMs: nowMs - DEFAULT_DELEGATION_STRIKE_WINDOW_MS - 1_000 },
          { status: "failed", updatedAtMs: nowMs - 2_000 },
          { status: "running", updatedAtMs: nowMs - 1_500 },
          { status: "failed", updatedAtMs: nowMs - 1_000 },
        ],
        nowMs,
      });
      assert.isFalse(result.tripped);
      assert.equal(result.consecutiveFailures, 2);
    });
  });

  describe("evaluateDelegationProviderIsolation", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");

    it("blocks a disallowed parent driver from delegating into a restricted target project", () => {
      const result = evaluateDelegationProviderIsolation({
        parentDriver: claude,
        childDriver: codex,
        parentProjectDisallowed: new Set(),
        targetProjectDisallowed: new Set([claude]),
      });
      assert.isFalse(result.allowed);
      if (!result.allowed) {
        assert.equal(result.code, "provider_disallowed_for_project");
        assert.include(result.message, "claudeAgent");
      }
    });

    it("blocks spawning a disallowed child driver inside a restricted project", () => {
      const result = evaluateDelegationProviderIsolation({
        parentDriver: codex,
        childDriver: claude,
        parentProjectDisallowed: new Set([claude]),
        targetProjectDisallowed: new Set([claude]),
      });
      assert.isFalse(result.allowed);
      if (!result.allowed) {
        assert.equal(result.code, "provider_disallowed_for_project");
      }
    });

    it("blocks spawning a child driver disallowed by the calling project even into an unrestricted target", () => {
      const result = evaluateDelegationProviderIsolation({
        parentDriver: codex,
        childDriver: claude,
        parentProjectDisallowed: new Set([claude]),
        targetProjectDisallowed: new Set(),
      });
      assert.isFalse(result.allowed);
      if (!result.allowed) {
        assert.equal(result.code, "provider_disallowed_for_project");
      }
    });

    it("permits delegation when neither parent nor child driver is disallowed", () => {
      const result = evaluateDelegationProviderIsolation({
        parentDriver: codex,
        childDriver: codex,
        parentProjectDisallowed: new Set([claude]),
        targetProjectDisallowed: new Set([claude]),
      });
      assert.isTrue(result.allowed);
    });
  });
});
