import {
  OptimizationProposalId,
  ProjectId,
  type OptimizationProposalSummary,
  type UpstreamRadarSource,
  type WorkflowRun,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { proposalHandoffModels } from "./optimizationProposals.ts";
import {
  autonomousIterationInputOverrides,
  deriveDispatchSnapshot,
  isProposalActivelyIterating,
  isProposalRetryable,
} from "./dispatchConsole.ts";

const projectId = ProjectId.make("proj-1");

const makeProposal = (
  overrides: Partial<Omit<OptimizationProposalSummary, "id">> & { id: string; title: string },
): OptimizationProposalSummary => ({
  projectId,
  disposition: "new",
  priority: 0,
  revision: 1,
  latestIteration: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...overrides,
  id: OptimizationProposalId.make(overrides.id),
});

const makeRun = (
  overrides: Partial<WorkflowRun> & { runId: string; status: WorkflowRun["status"] },
): WorkflowRun => ({
  workflow: "autonomous-iteration",
  version: 1,
  title: "Iteration run",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  endedAt: null,
  ...overrides,
});

describe("dispatchConsole", () => {
  it("classifies retryable, pending, ready, and actively iterating proposals by priority and revision", () => {
    const retryable = makeProposal({
      id: "p-retry",
      title: "Fix stale check",
      disposition: "accepted",
      priority: 2,
      revision: 3,
      latestIteration: {
        proposalRevision: 3,
        runId: "run-1",
        outcome: "reverted",
        finalHead: null,
        attemptCount: 2,
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    });
    const staleFailed = makeProposal({
      id: "p-ready-after-bump",
      title: "Already bumped for retry",
      disposition: "accepted",
      priority: 3,
      revision: 4,
      latestIteration: {
        proposalRevision: 3,
        runId: "run-2",
        outcome: "reverted",
        finalHead: null,
        attemptCount: 2,
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    });
    const active = makeProposal({
      id: "p-active",
      title: "Currently running",
      disposition: "accepted",
      revision: 2,
      latestIteration: {
        proposalRevision: 2,
        runId: "run-3",
        outcome: "claimed",
        finalHead: null,
        attemptCount: 1,
        updatedAt: "2026-12-03T00:00:00.000Z",
      },
    });
    const pendingLow = makeProposal({
      id: "p-low",
      title: "Low priority",
      priority: 1,
      updatedAt: "2026-12-03T00:00:00.000Z",
    });
    const pendingHigh = makeProposal({
      id: "p-high",
      title: "High priority",
      priority: 3,
      updatedAt: "2026-12-02T00:00:00.000Z",
    });

    expect(isProposalRetryable(retryable)).toBe(true);
    expect(isProposalRetryable(staleFailed)).toBe(false);
    expect(isProposalActivelyIterating(active)).toBe(true);

    const sources: UpstreamRadarSource[] = [
      {
        sourceKey: "upstream",
        label: "upstream (main)",
        remoteName: "upstream",
        remoteUrl: "https://example.com/org/repo.git",
        branchRef: "refs/remotes/upstream/main",
        lastScannedSha: null,
        scannedAt: null,
      },
    ];

    const snapshot = deriveDispatchSnapshot({
      proposals: [retryable, staleFailed, active, pendingLow, pendingHigh],
      workflowRuns: [
        makeRun({ runId: "r-wait", status: "waiting", updatedAt: "2026-12-03T02:00:00.000Z" }),
        makeRun({ runId: "r-run", status: "running", updatedAt: "2026-12-03T01:00:00.000Z" }),
        makeRun({ runId: "r-done", status: "completed", updatedAt: "2026-12-03T03:00:00.000Z" }),
      ],
      radarSources: sources,
      lastRadarScan: {
        dryRun: true,
        scannedSources: sources,
        createdCount: 0,
        duplicateCount: 0,
        candidates: [
          {
            sha: "abcdef123456",
            subject: "fix: real candidate",
            category: "bugfix",
            score: 75,
            filesChanged: 2,
            proposalId: null,
            outcome: null,
          },
          {
            sha: "123456abcdef",
            subject: "chore: lockfile",
            category: "feature",
            score: 0,
            filesChanged: 1,
            proposalId: null,
            outcome: "skipped",
          },
        ],
      },
    });

    expect(snapshot.retryableProposals.map((p) => p.id)).toEqual([retryable.id]);
    expect(snapshot.acceptedReadyProposals.map((p) => p.id)).toEqual([staleFailed.id]);
    expect(snapshot.activeIterationProposals.map((p) => p.id)).toEqual([active.id]);
    expect(snapshot.pendingProposals.map((p) => p.id)).toEqual([pendingHigh.id, pendingLow.id]);
    expect(snapshot.attentionRuns.map((r) => r.runId)).toEqual(["r-wait"]);
    expect(snapshot.runningRuns.map((r) => r.runId)).toEqual(["r-run"]);
    expect(snapshot.counts).toEqual({
      attentionRuns: 1,
      runningRuns: 1,
      retryableProposals: 1,
      pendingProposals: 2,
      acceptedReadyProposals: 1,
      activeIterations: 1,
      radarSources: 1,
      radarCandidates: 1,
      memoryClusters: 0,
    });

    expect(autonomousIterationInputOverrides([])).toBeUndefined();
    expect(
      autonomousIterationInputOverrides([
        { instanceId: "agy", model: "gemini-4-neon" },
        { instanceId: "codex", model: "gpt-6.2-sol" },
      ]),
    ).toBeUndefined();
    expect(
      autonomousIterationInputOverrides([
        { instanceId: "codex", model: "gpt-1" },
        { instanceId: "codex", model: "gpt-2" },
        { instanceId: "codex", model: "gpt-3" },
        { instanceId: "codex", model: "gpt-4" },
        { instanceId: "claude", model: "claude-1" },
        { instanceId: "claude", model: "claude-2" },
        { instanceId: "agy", model: "gemini-1" },
        { instanceId: "agy", model: "gemini-2" },
        { instanceId: "agy", model: "gemini-3" },
      ]),
    ).toEqual({
      planner: [
        { instanceId: "codex", model: "gpt-1" },
        { instanceId: "claude", model: "claude-1" },
        { instanceId: "agy", model: "gemini-1" },
        { instanceId: "codex", model: "gpt-2" },
        { instanceId: "codex", model: "gpt-3" },
        { instanceId: "codex", model: "gpt-4" },
        { instanceId: "claude", model: "claude-2" },
        { instanceId: "agy", model: "gemini-2" },
      ],
      writer: [
        { instanceId: "codex", model: "gpt-1" },
        { instanceId: "claude", model: "claude-1" },
        { instanceId: "agy", model: "gemini-1" },
        { instanceId: "codex", model: "gpt-2" },
        { instanceId: "codex", model: "gpt-3" },
        { instanceId: "codex", model: "gpt-4" },
        { instanceId: "claude", model: "claude-2" },
        { instanceId: "agy", model: "gemini-2" },
      ],
      auditor: [
        { instanceId: "claude", model: "claude-1" },
        { instanceId: "agy", model: "gemini-1" },
        { instanceId: "claude", model: "claude-2" },
        { instanceId: "agy", model: "gemini-2" },
        { instanceId: "codex", model: "gpt-1" },
        { instanceId: "codex", model: "gpt-2" },
        { instanceId: "codex", model: "gpt-3" },
        { instanceId: "codex", model: "gpt-4" },
      ],
    });
    const tenInstances = Array.from({ length: 10 }, (_, index) => ({
      instanceId: `inst-${index}`,
      model: `model-${index}`,
    }));
    const capped = autonomousIterationInputOverrides(tenInstances);
    expect(capped?.planner).toHaveLength(8);
    expect(new Set(capped?.planner.map((entry) => entry.instanceId)).size).toBe(8);

    // Non-Plan providers (e.g. Pi) are excluded from planner and auditor while remaining eligible for writer.
    const withPi = autonomousIterationInputOverrides([
      { instanceId: "claude", model: "claude-1", supportsPlanMode: true },
      { instanceId: "claude", model: "claude-2", supportsPlanMode: true },
      { instanceId: "cursor", model: "cursor-1", supportsPlanMode: true },
      { instanceId: "codex", model: "codex-1", supportsPlanMode: true },
      { instanceId: "pi", model: "pi-1", supportsPlanMode: false },
    ]);
    expect(withPi?.planner.map((e) => e.instanceId)).not.toContain("pi");
    expect(withPi?.auditor.map((e) => e.instanceId)).not.toContain("pi");
    expect(withPi?.auditor[0]?.instanceId).toBe("cursor");
    expect(withPi?.writer.map((e) => e.instanceId)).toContain("pi");

    // When only two Plan-capable providers exist alongside a non-Plan writer, writer prefers the non-Plan provider.
    const twoPlanOneWriter = autonomousIterationInputOverrides([
      { instanceId: "claude", model: "claude-1", supportsPlanMode: true },
      { instanceId: "codex", model: "codex-1", supportsPlanMode: true },
      { instanceId: "pi", model: "pi-1", supportsPlanMode: false },
    ]);
    expect(twoPlanOneWriter?.planner.map((e) => e.instanceId)).toEqual(["claude", "codex"]);
    expect(twoPlanOneWriter?.writer[0]?.instanceId).toBe("pi");
    expect(twoPlanOneWriter?.auditor.map((e) => e.instanceId)).toEqual(["codex", "claude"]);

    // Fewer than two Plan-capable providers cannot staff both planner and auditor.
    expect(
      autonomousIterationInputOverrides([
        { instanceId: "claude", model: "claude-1", supportsPlanMode: true },
        { instanceId: "pi", model: "pi-1", supportsPlanMode: false },
        { instanceId: "grok", model: "grok-1", supportsPlanMode: false },
      ]),
    ).toBeUndefined();

    // OpenCode V1 hides the composer toggle but advertises supportsPlanInteractionMode: true,
    // so Claude + OpenCode V1 + Pi can staff planner/auditor (Claude, OpenCode V1) and writer (Pi).
    const baseProvider = {
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-12-08T00:00:00.000Z",
      slashCommands: [],
      skills: [],
    };
    const handoffModels = proposalHandoffModels(
      [
        {
          ...baseProvider,
          instanceId: "claude" as never,
          driver: "claudeAgent" as never,
          showInteractionModeToggle: true,
          models: [
            { slug: "claude-sonnet", name: "Claude Sonnet", isCustom: false, capabilities: null },
          ],
        },
        {
          ...baseProvider,
          instanceId: "opencode-v1" as never,
          driver: "opencode" as never,
          showInteractionModeToggle: false,
          supportsPlanInteractionMode: true,
          models: [
            { slug: "opencode-model", name: "OpenCode Model", isCustom: false, capabilities: null },
          ],
        },
        {
          ...baseProvider,
          instanceId: "pi" as never,
          driver: "pi" as never,
          showInteractionModeToggle: false,
          models: [{ slug: "pi-model", name: "Pi Model", isCustom: false, capabilities: null }],
        },
      ],
      undefined,
      ProjectId.make("project-1"),
    );
    const openCodeV1Overrides = autonomousIterationInputOverrides(
      handoffModels.map((entry) => ({
        ...entry.model,
        supportsPlanMode: entry.supportsPlanMode,
      })),
    );
    expect(openCodeV1Overrides?.planner.map((e) => e.instanceId)).toEqual([
      "claude",
      "opencode-v1",
    ]);
    expect(openCodeV1Overrides?.auditor.map((e) => e.instanceId)).toEqual([
      "opencode-v1",
      "claude",
    ]);
    expect(openCodeV1Overrides?.writer[0]?.instanceId).toBe("pi");

    // Older servers omit supportsPlanInteractionMode on OpenCode v1 while reporting
    // showInteractionModeToggle: false; the client must still keep OpenCode Plan-eligible.
    const legacyServerModels = proposalHandoffModels(
      [
        {
          ...baseProvider,
          instanceId: "codex" as never,
          driver: "codex" as never,
          showInteractionModeToggle: true,
          models: [
            { slug: "codex-model", name: "Codex Model", isCustom: false, capabilities: null },
          ],
        },
        {
          ...baseProvider,
          instanceId: "opencode-v1" as never,
          driver: "opencode" as never,
          showInteractionModeToggle: false,
          models: [
            { slug: "opencode-model", name: "OpenCode Model", isCustom: false, capabilities: null },
          ],
        },
        {
          ...baseProvider,
          instanceId: "pi" as never,
          driver: "pi" as never,
          showInteractionModeToggle: false,
          models: [{ slug: "pi-model", name: "Pi Model", isCustom: false, capabilities: null }],
        },
      ],
      undefined,
      ProjectId.make("project-1"),
    );
    const legacyOverrides = autonomousIterationInputOverrides(
      legacyServerModels.map((entry) => ({
        ...entry.model,
        supportsPlanMode: entry.supportsPlanMode,
      })),
    );
    expect(legacyOverrides?.planner.map((e) => e.instanceId)).toEqual(["codex", "opencode-v1"]);
    expect(legacyOverrides?.auditor.map((e) => e.instanceId)).toEqual(["opencode-v1", "codex"]);
    expect(legacyOverrides?.writer[0]?.instanceId).toBe("pi");

    // Older servers omit both supportsPlanInteractionMode and showInteractionModeToggle on
    // acpRegistry; it must fail closed so Dispatch does not assign ACP Registry to Plan stages.
    const legacyAcpRegistryModels = proposalHandoffModels(
      [
        {
          ...baseProvider,
          instanceId: "codex" as never,
          driver: "codex" as never,
          showInteractionModeToggle: true,
          models: [
            { slug: "codex-model", name: "Codex Model", isCustom: false, capabilities: null },
          ],
        },
        {
          ...baseProvider,
          instanceId: "acp-registry-agent" as never,
          driver: "acpRegistry" as never,
          models: [{ slug: "acp-model", name: "ACP Model", isCustom: false, capabilities: null }],
        },
        {
          ...baseProvider,
          instanceId: "pi" as never,
          driver: "pi" as never,
          showInteractionModeToggle: false,
          models: [{ slug: "pi-model", name: "Pi Model", isCustom: false, capabilities: null }],
        },
      ],
      undefined,
      ProjectId.make("project-1"),
    );
    expect(
      legacyAcpRegistryModels.find((entry) => entry.model.instanceId === "acp-registry-agent")
        ?.supportsPlanMode,
    ).toBe(false);
    expect(
      autonomousIterationInputOverrides(
        legacyAcpRegistryModels.map((entry) => ({
          ...entry.model,
          supportsPlanMode: entry.supportsPlanMode,
        })),
      ),
    ).toBeUndefined();
  });
});
