#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// Resolve from process.cwd() (expected: packages/client-runtime) so clients/macos stays outside pnpm globs.
const clientRuntimeDir = process.cwd();
const { DateTime } = await import(
  NodeURL.pathToFileURL(NodePath.join(clientRuntimeDir, "node_modules/effect/dist/index.js")).href
);
const { applyOrchestrationV2ProjectionEvent } = await import(
  NodeURL.pathToFileURL(NodePath.join(clientRuntimeDir, "src/state/orchestrationV2Projection.ts"))
    .href
);
const { applyShellStreamEvents, mergeShellSnapshotProjects } = await import(
  NodeURL.pathToFileURL(NodePath.join(clientRuntimeDir, "src/state/shellReducer.ts")).href
);
const { restoreSnapshotBodies } = await import(
  NodeURL.pathToFileURL(
    NodePath.resolve(clientRuntimeDir, "../shared/src/orchestrationV2DedupedBodies.ts"),
  ).href
);

const OUT_PATH = NodePath.resolve(
  import.meta.dirname,
  "../crates/zxcz-sync/tests/fixtures/reducer-goldens.json",
);

const dt = (iso: string) => DateTime.makeUnsafe(iso);

function toWireJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (DateTime.isDateTime(value)) {
    return DateTime.formatIso(value);
  }
  if (Array.isArray(value)) {
    return value.map(toWireJson);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = toWireJson(v);
  }
  return out;
}

function buildThreadGolden() {
  const initialProjection: any = {
    thread: {
      id: "thread:golden-1",
      projectId: "proj:golden-1",
      title: "Golden Thread",
      providerInstanceId: "codex-default",
      modelSelection: { provider: "codex", model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      createdAt: dt("2026-12-09T00:00:00.000Z"),
      updatedAt: dt("2026-12-09T00:00:00.000Z"),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [
      {
        id: "sub:1",
        prompt: "Audit the diff carefully",
        result: "Looks clean",
      },
    ],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [
      {
        id: "pturn:1",
        tokenUsage: { inputTokens: 1200, outputTokens: 340 },
      },
    ],
    runtimeRequests: [],
    messages: [
      {
        id: "msg:seed",
        role: "assistant",
        text: "Seed restored body",
      },
    ],
    plans: [],
    turnItems: [
      {
        id: "item:seed",
        threadId: "thread:golden-1",
        runId: null,
        nodeId: null,
        ordinal: 1,
        type: "assistant_message",
        messageId: "msg:seed",
        text: "",
        textOmitted: true,
        streaming: false,
      },
    ],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: "thread:golden-1",
        sourceItemId: "item:seed",
        item: {
          id: "item:seed",
          threadId: "thread:golden-1",
          runId: null,
          nodeId: null,
          ordinal: 1,
          type: "assistant_message",
          messageId: "msg:seed",
          text: "",
          textOmitted: true,
          streaming: false,
        },
      },
    ],
    updatedAt: dt("2026-12-09T00:00:00.000Z"),
  };

  const events: any[] = [
    // 1. Queued run + queued user item (must stay hidden while queued)
    {
      type: "run.created",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:00.000Z"),
      payload: {
        id: "run:1",
        threadId: "thread:golden-1",
        ordinal: 1,
        status: "queued",
        startedAt: null,
        completedAt: null,
      },
    },
    {
      type: "turn-item.updated",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:01.000Z"),
      payload: {
        id: "item:queued-user",
        threadId: "thread:golden-1",
        runId: "run:1",
        nodeId: null,
        ordinal: 2,
        type: "user_message",
        messageId: "msg:u1",
        inputIntent: "queued_turn",
        text: "Run tests please",
        attachments: [],
      },
    },
    // 2. Run leaves queue -> queued user item becomes visible; output submitted then run updated without output must keep output
    {
      type: "run.updated",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:02.000Z"),
      payload: {
        id: "run:1",
        threadId: "thread:golden-1",
        ordinal: 1,
        status: "running",
        startedAt: dt("2026-12-09T00:01:02.000Z"),
        completedAt: null,
      },
    },
    {
      type: "run.output-submitted",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:03.000Z"),
      payload: {
        runId: "run:1",
        output: { verdict: "pass" },
      },
    },
    {
      type: "run.updated",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:04.000Z"),
      payload: {
        id: "run:1",
        threadId: "thread:golden-1",
        ordinal: 1,
        status: "completed",
        startedAt: dt("2026-12-09T00:01:02.000Z"),
        completedAt: dt("2026-12-09T00:01:04.000Z"),
      },
    },
    // 3. Deduped message + turn item
    {
      type: "message.updated",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:05.000Z"),
      payload: {
        id: "msg:a1",
        role: "assistant",
        text: "All 42 tests passed.",
      },
    },
    {
      type: "turn-item.updated",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:06.000Z"),
      payload: {
        id: "item:asst-1",
        threadId: "thread:golden-1",
        runId: "run:1",
        nodeId: "node:1",
        ordinal: 3,
        type: "assistant_message",
        messageId: "msg:a1",
        text: "",
        textOmitted: true,
        streaming: false,
      },
    },
    // 4. Deduped subagent item
    {
      type: "turn-item.updated",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:07.000Z"),
      payload: {
        id: "item:sub-1",
        threadId: "thread:golden-1",
        runId: "run:1",
        nodeId: "node:1",
        ordinal: 4,
        type: "subagent",
        subagentId: "sub:1",
        prompt: "",
        promptOmitted: true,
        result: null,
        resultOmitted: true,
      },
    },
    // 5. Superseded run_interrupt_result without matching request -> hidden
    {
      type: "run-attempt.created",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:08.000Z"),
      payload: {
        id: "att:1",
        runId: "run:1",
        rootNodeId: "node:sup",
        status: "superseded",
      },
    },
    {
      type: "turn-item.updated",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:09.000Z"),
      payload: {
        id: "item:hidden-interrupt",
        threadId: "thread:golden-1",
        runId: "run:1",
        nodeId: "node:sup",
        ordinal: 5,
        type: "run_interrupt_result",
        message: "Superseded steer",
      },
    },
    // 6. Provider turn update without tokenUsage preserves prior tokenUsage
    {
      type: "provider-turn.updated",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:01:10.000Z"),
      payload: {
        id: "pturn:1",
        status: "completed",
      },
    },
    // 7. Visit recorded does NOT bump projection.updatedAt
    {
      type: "thread.visit-recorded",
      threadId: "thread:golden-1",
      occurredAt: dt("2026-12-09T00:09:00.000Z"),
      payload: {
        lastVisitedAt: dt("2026-12-09T00:09:00.000Z"),
      },
    },
  ];

  let current = restoreSnapshotBodies(initialProjection);
  for (const ev of events) {
    current = applyOrchestrationV2ProjectionEvent(current, ev)!;
  }

  return {
    initialProjection: toWireJson(initialProjection),
    events: events.map(toWireJson),
    expectedProjection: toWireJson(current),
  };
}

function buildShellGolden() {
  const initialSnapshot: any = {
    schemaVersion: 1,
    snapshotSequence: 100,
    projects: [
      {
        id: "proj:1",
        title: "Demo",
        workspaceRoot: "/repo/demo",
        repositoryIdentity: {
          canonicalKey: "github:example/demo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/example/demo.git",
          },
          displayName: "example/demo",
          provider: "github",
          owner: "example",
          name: "demo",
        },
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
    ],
    threads: [
      {
        id: "thread:1",
        projectId: "proj:1",
        title: "Active thread",
        providerInstanceId: "codex-default",
        modelSelection: { provider: "codex", model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        lineage: { parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        activeProviderThreadId: null,
        latestRunId: null,
        activeRunId: null,
        status: "idle",
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        latestUserMessageAt: null,
        hasActionableProposedPlan: false,
        itemCount: 1,
        visibleItemCount: 1,
        createdAt: dt("2026-12-09T00:00:00.000Z"),
        updatedAt: dt("2026-12-09T00:00:00.000Z"),
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        deletedAt: null,
      },
    ],
    archivedThreads: [],
  };

  const enrichmentSnapshot: any = {
    ...initialSnapshot,
    projects: [
      {
        ...initialSnapshot.projects[0],
        repositoryIdentity: null,
      },
    ],
  };

  const deltas: any[] = [
    // Stale seq 100 must be ignored
    {
      kind: "project.removed",
      sequence: 100,
      projectId: "proj:1",
    },
    // Project update with null repositoryIdentity keeps previous identity for same workspaceRoot
    {
      kind: "project.updated",
      sequence: 101,
      project: {
        ...initialSnapshot.projects[0],
        title: "t3code-renamed",
        repositoryIdentity: null,
      },
    },
    // Archiving thread:1 via location="archived" removes it from active threads
    {
      kind: "thread.updated",
      sequence: 102,
      location: "archived",
      thread: {
        ...initialSnapshot.threads[0],
        archivedAt: dt("2026-12-09T00:02:00.000Z"),
      },
    },
  ];

  // Authoritative merge preserves repositoryIdentity when next has null for same workspaceRoot
  const afterMerge = mergeShellSnapshotProjects(initialSnapshot, enrichmentSnapshot);
  const afterDeltas = applyShellStreamEvents(afterMerge, deltas);

  return {
    initialSnapshot: toWireJson(initialSnapshot),
    secondSnapshot: toWireJson(enrichmentSnapshot),
    deltas: deltas.map(toWireJson),
    expectedSnapshot: toWireJson(afterDeltas),
  };
}

const golden = {
  generator: "clients/macos/tools/gen-reducer-goldens.ts",
  thread: buildThreadGolden(),
  shell: buildShellGolden(),
};

const serialized = `${JSON.stringify(golden, null, 2)}\n`;
const checkOnly = process.argv.includes("--check");

if (checkOnly) {
  if (!NodeFS.existsSync(OUT_PATH)) {
    console.error(`Missing golden fixture: ${OUT_PATH}`);
    process.exit(1);
  }
  const existing = NodeFS.readFileSync(OUT_PATH, "utf8");
  if (existing !== serialized) {
    console.error("reducer-goldens.json is out of date! Re-run gen-reducer-goldens.ts.");
    process.exit(1);
  }
  console.log("reducer-goldens.json is up to date.");
} else {
  NodeFS.mkdirSync(NodePath.dirname(OUT_PATH), { recursive: true });
  NodeFS.writeFileSync(OUT_PATH, serialized, "utf8");
  console.log(`Wrote ${OUT_PATH} (${serialized.length} bytes).`);
}
