import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  MemoryId,
  OptimizationProposalId,
  ProjectId,
  type MemoryConsolidateInput,
  type MemoryConsolidateResult,
  type OptimizationProposalSummary,
  type UpstreamRadarScanInput,
  type UpstreamRadarSource,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { SettingsDispatchRouteScreen } from "./SettingsDispatchRouteScreen";

const actions = vi.hoisted(() => ({ triage: vi.fn(), scan: vi.fn(), consolidate: vi.fn() }));
const environmentId = EnvironmentId.make("linked");
const firstId = ProjectId.make("first");
const secondId = ProjectId.make("second");
const timestamp = "2026-12-01T00:00:00Z";
const first = {
  environmentId,
  id: firstId,
  title: "First checkout",
  workspaceRoot: "/first",
  createdAt: timestamp,
  updatedAt: timestamp,
  defaultModelSelection: null,
  scripts: [],
} satisfies EnvironmentProject;
const second = { ...first, id: secondId, title: "Second checkout", workspaceRoot: "/second" };
const retry = {
  projectId: firstId,
  id: OptimizationProposalId.make("retry"),
  title: "Retry cache fix",
  disposition: "accepted",
  revision: 2,
  createdAt: timestamp,
  updatedAt: timestamp,
  latestIteration: {
    proposalRevision: 2,
    runId: "previous-run",
    attemptCount: 1,
    outcome: "needs_attention",
    finalHead: null,
    updatedAt: timestamp,
  },
} satisfies OptimizationProposalSummary;
const source = {
  sourceKey: "upstream",
  remoteName: "upstream",
  remoteUrl: "https://example.com/project.git",
  label: "Upstream main",
  branchRef: "refs/remotes/upstream/main",
  lastScannedSha: null,
  scannedAt: null,
} satisfies UpstreamRadarSource;
const revisions = [
  { id: MemoryId.make("c23066d5-73d8-40e8-9ab8-ff371214c926"), revision: 2 },
  { id: MemoryId.make("12d30b25-5015-4bc8-858c-075eb4222977"), revision: 5 },
];
const preview = {
  dryRun: true,
  archivedCount: 0,
  createdCount: 0,
  clusters: [
    {
      kind: "lesson",
      sourceIds: revisions.map(({ id }) => id),
      sourceRevisions: revisions,
      mergedTitle: "Merge repeated build notes",
      mergedContent: "Keep the cache.",
      topics: [],
      consolidatedId: null,
    },
  ],
} satisfies MemoryConsolidateResult;

function Container({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div>
      {title}
      <div>{children}</div>
    </div>
  );
}

vi.mock("react-native", () => ({ View: Container }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Container }));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button
      type="button"
      disabled={props.disabled}
      aria-label={props.label}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    children: ReactNode;
    actions: readonly { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div>
      {props.children}
      {props.actions.map(({ id, title }) => (
        <button
          key={id}
          type="button"
          aria-label={title}
          onClick={() => props.onPressAction({ nativeEvent: { event: id } })}
        >
          {title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Container }));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Container }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Container }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({}),
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: [{ environmentId, label: "Linked" }],
    selectedProjectKey: null,
    selectableProjectGroups: [],
  }),
}));
vi.mock("../../state/entities", () => ({ useProjects: () => [first, second] }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/optimizationProposals", () => {
  const granted = Atom.make(true);
  return {
    optimizationProposals: {
      list: ({ projectId }: { projectId: ProjectId }) =>
        Atom.make(AsyncResult.success({ proposals: projectId === firstId ? [retry] : [] })),
      triage: Object.assign(actions.triage, { permissionAtom: () => granted }),
    },
  };
});
vi.mock("../../state/upstreamRadar", () => {
  const granted = Atom.make(true);
  return {
    upstreamRadar: {
      sources: () => Atom.make(AsyncResult.success({ sources: [source] })),
      scan: Object.assign(actions.scan, { permissionAtom: () => granted }),
    },
  };
});
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Atom.make(
    () => new Map([[environmentId, { settings: { workflowsEnabled: true } }]]),
  ),
  serverEnvironment: {
    workflowsLive: () =>
      Atom.make(
        AsyncResult.success({
          workflows: [{ name: "autonomous-iteration", version: 1, triggers: [] }],
          runs: [
            {
              runId: "waiting-run",
              workflow: "autonomous-iteration",
              version: 1,
              title: "Approve iteration",
              status: "waiting",
              detail: null,
              result: null,
              pauses: 0,
              retired: false,
              resumesAt: null,
              parentRunId: null,
              parentStep: null,
              startedAt: timestamp,
              updatedAt: timestamp,
              endedAt: null,
            },
          ],
          questions: [],
        }),
      ),
  },
}));
vi.mock("../../state/memory", () => {
  const granted = Atom.make(true);
  return {
    memoryEnvironment: {
      canRead: () => granted,
      consolidate: Object.assign(actions.consolidate, { permissionAtom: () => granted }),
    },
  };
});

it("retries proposals, scans upstream and applies memory only for the current preview", async () => {
  actions.triage.mockResolvedValue(AsyncResult.success(retry));
  actions.scan.mockImplementation(async ({ input }: { input: UpstreamRadarScanInput }) =>
    AsyncResult.success({
      dryRun: input.dryRun,
      scannedSources: [source],
      candidates: [],
      createdCount: 0,
      duplicateCount: 0,
    }),
  );
  const stale = Promise.withResolvers<AsyncResult.Success<MemoryConsolidateResult>>();
  actions.consolidate
    .mockReturnValueOnce(stale.promise)
    .mockImplementation(async ({ input }: { input: MemoryConsolidateInput }) =>
      AsyncResult.success(
        input.dryRun ? preview : { ...preview, dryRun: false, archivedCount: 2, createdCount: 1 },
      ),
    );
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  const button = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const click = (label: string) => act(async () => button(label)!.click());
  const testGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
  const previous = testGlobal.IS_REACT_ACT_ENVIRONMENT;
  testGlobal.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <SettingsDispatchRouteScreen />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("Approve iteration");
    expect(container.textContent).toContain("Upstream main");
    await click("Retry iteration");
    expect(actions.triage).toHaveBeenCalledWith({
      environmentId,
      input: {
        projectId: firstId,
        proposalId: retry.id,
        expectedRevision: 2,
        disposition: "accepted",
        retryIteration: true,
      },
    });
    await click("Preview scan");
    expect(actions.scan).toHaveBeenLastCalledWith({
      environmentId,
      input: { projectId: firstId, dryRun: true },
    });
    await click("Fetch and scan");
    expect(actions.scan).toHaveBeenLastCalledWith({
      environmentId,
      input: { projectId: firstId, dryRun: false, fetch: true },
    });
    await click("Preview consolidation");
    await click("Second checkout");
    await act(async () => stale.resolve(AsyncResult.success(preview)));
    expect(button("Consolidate now")).toBeNull();
    expect(button("Retry iteration")).toBeNull();

    await click("Preview consolidation");
    expect(container.textContent).toContain("Merge repeated build notes");
    expect(actions.consolidate).toHaveBeenLastCalledWith({
      environmentId,
      input: { projectId: secondId, scope: "project", dryRun: true },
    });
    await click("Consolidate now");
    expect(actions.consolidate).toHaveBeenLastCalledWith({
      environmentId,
      input: { projectId: secondId, scope: "project", dryRun: false, expectedSources: revisions },
    });
    expect(button("Consolidate now")).toBeNull();
    expect(container.textContent).toContain("2 archived, 1 merged");
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    testGlobal.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
