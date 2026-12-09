import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  OptimizationProposalId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AuthEnvironmentScope,
  type OptimizationProposalSummary,
  type ServerProvider,
  type UpstreamRadarScanInput,
  type UpstreamRadarScanResult,
  type UpstreamRadarSource,
  type WorkflowRun,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { upstreamRadar } from "../../state/upstreamRadar";
import { DispatchPage } from "./DispatchPage";

const calls = vi.hoisted(() => ({
  triage: vi.fn(),
  handoff: vi.fn(),
  scan: vi.fn(),
  providers: [] as ServerProvider[],
}));

function makeProvider(
  driver: string,
  modelSlugs: ReadonlyArray<string> = ["default"],
  options?: { readonly supportsPlanInteractionMode?: boolean },
): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    checkedAt: "2026-12-01T00:00:00.000Z",
    auth: { status: "authenticated" },
    ...(options?.supportsPlanInteractionMode === undefined
      ? {}
      : {
          supportsPlanInteractionMode: options.supportsPlanInteractionMode,
          showInteractionModeToggle: options.supportsPlanInteractionMode,
        }),
    models: modelSlugs.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

function setup(providers: ReadonlyArray<ServerProvider> = []) {
  calls.triage.mockReset();
  calls.handoff.mockReset();
  calls.scan.mockReset();
  calls.providers = [...providers];
}

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("first-project");
const remoteEnvironmentId = EnvironmentId.make("remote");
const remoteProjectId = ProjectId.make("remote-project");
const timestamp = "2026-12-01T00:00:00.000Z";
const project = {
  id: projectId,
  environmentId,
  title: "First checkout",
  workspaceRoot: "/first",
  createdAt: timestamp,
  updatedAt: timestamp,
  defaultModelSelection: null,
  scripts: [],
} satisfies EnvironmentProject;

const remoteProject = {
  ...project,
  environmentId: remoteEnvironmentId,
  id: remoteProjectId,
  title: "Remote checkout",
} satisfies EnvironmentProject;

const base = { projectId, revision: 2, createdAt: timestamp, updatedAt: timestamp };
const pending = {
  ...base,
  id: OptimizationProposalId.make("pending"),
  title: "Fix rebuilds",
  disposition: "new",
} satisfies OptimizationProposalSummary;
const retry = {
  ...base,
  id: OptimizationProposalId.make("retry"),
  title: "Keep the cache",
  disposition: "accepted",
  latestIteration: {
    proposalRevision: 2,
    runId: "prior-run",
    attemptCount: 1,
    outcome: "reverted",
    finalHead: null,
    updatedAt: timestamp,
  },
} satisfies OptimizationProposalSummary;
const ready = {
  ...base,
  id: OptimizationProposalId.make("ready"),
  title: "Stream updates",
  disposition: "accepted",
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
const run = {
  runId: "waiting-run",
  workflow: "autonomous-iteration",
  version: 1,
  title: "Approve the change",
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
} satisfies WorkflowRun;

vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useProjects: () => [
    { ...project, id: ProjectId.make("scratch"), isScratch: true, title: "Scratch" },
    remoteProject,
    project,
  ],
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: remoteEnvironmentId,
        label: "Remote",
        serverConfig: { settings: { workflowsEnabled: false } },
      },
      { environmentId, label: "Local", serverConfig: { settings: { workflowsEnabled: true } } },
    ],
  }),
  useConnectedEnvironmentIds: () => [remoteEnvironmentId, environmentId],
  useEnvironmentProviders: () => new Map([[environmentId, calls.providers]]),
  usePrimaryEnvironmentId: () => environmentId,
}));
vi.mock("../settings/useSettingsProjectGroups", () => ({ useSettingsProjectGroups: () => [] }));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: (id: EnvironmentId, scope: AuthEnvironmentScope) =>
    id === environmentId ||
    scope === AuthOrchestrationReadScope ||
    scope === AuthFilesystemReadScope,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/optimizationProposals", () => {
  const granted = Atom.make(true);
  return {
    optimizationProposals: {
      list: () => Atom.make(AsyncResult.success({ proposals: [pending, retry, ready] })),
      triage: Object.assign(calls.triage, { permissionAtom: () => granted }),
      handoff: Object.assign(calls.handoff, { permissionAtom: () => granted }),
    },
  };
});
vi.mock("../../state/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/server")>()),
  serverEnvironment: {
    workflowsLive: () =>
      Atom.make(
        AsyncResult.success({
          workflows: [{ name: "autonomous-iteration", version: 1, triggers: [] }],
          runs: [run],
          questions: [],
        }),
      ),
  },
}));
vi.mock("../../state/upstreamRadar", () => {
  const granted = Atom.make(true);
  return {
    upstreamRadar: {
      sources: () => Atom.make(AsyncResult.success({ sources: [source] })),
      scan: Object.assign(calls.scan, { permissionAtom: () => granted }),
    },
  };
});
vi.mock("../../state/memory", () => {
  const granted = Atom.make(true);
  return {
    memoryEnvironment: { canRead: () => granted, consolidate: { permissionAtom: () => granted } },
  };
});

it("triages the selected project and hands off a ready proposal", async () => {
  setup([
    makeProvider("codex", ["gpt-1", "gpt-2", "gpt-3", "gpt-4"], {
      supportsPlanInteractionMode: true,
    }),
    makeProvider("claude", ["claude-1"], { supportsPlanInteractionMode: true }),
    makeProvider("antigravity", ["gemini-1"], { supportsPlanInteractionMode: false }),
  ]);
  calls.triage.mockResolvedValue(AsyncResult.success(pending));
  calls.handoff.mockResolvedValue(AsyncResult.success({ targetReference: "started-run" }));
  const registry = AtomRegistry.make();
  using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <DispatchPage />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByRole("heading", { name: "Dispatch console" })).toBeVisible();
  await expect
    .element(screen.getByRole("combobox", { name: "Choose a project" }))
    .toHaveTextContent("First checkout");
  await expect
    .element(screen.getByRole("link", { name: "Approve the change" }))
    .toHaveAttribute("href", "/workflows?env=local&run=waiting-run");
  await expect.element(screen.getByRole("heading", { name: "Memory hygiene" })).toBeVisible();
  await screen.getByRole("button", { name: "Accept", exact: true }).click();
  expect(calls.triage).toHaveBeenLastCalledWith({
    environmentId,
    input: { projectId, proposalId: pending.id, expectedRevision: 2, disposition: "accepted" },
  });
  await screen
    .getByRole("listitem")
    .filter({ hasText: "Fix rebuilds" })
    .getByRole("button", { name: "Dismiss" })
    .click();
  expect(calls.triage).toHaveBeenLastCalledWith({
    environmentId,
    input: { projectId, proposalId: pending.id, expectedRevision: 2, disposition: "dismissed" },
  });
  await screen.getByRole("button", { name: "Retry iteration" }).click();
  expect(calls.triage).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      projectId,
      proposalId: retry.id,
      expectedRevision: 2,
      disposition: "accepted",
      retryIteration: true,
    },
  });
  await screen.getByRole("button", { name: "Start autonomous iteration" }).click();
  expect(calls.handoff).toHaveBeenCalledWith({
    environmentId,
    input: {
      projectId,
      proposalId: ready.id,
      expectedRevision: 2,
      destination: {
        kind: "workflow",
        workflow: "autonomous-iteration",
        inputOverrides: {
          planner: [
            { instanceId: "codex", model: "gpt-1" },
            { instanceId: "claude", model: "claude-1" },
            { instanceId: "codex", model: "gpt-2" },
            { instanceId: "codex", model: "gpt-3" },
            { instanceId: "codex", model: "gpt-4" },
          ],
          writer: [
            { instanceId: "antigravity", model: "gemini-1" },
            { instanceId: "codex", model: "gpt-1" },
            { instanceId: "claude", model: "claude-1" },
            { instanceId: "codex", model: "gpt-2" },
            { instanceId: "codex", model: "gpt-3" },
            { instanceId: "codex", model: "gpt-4" },
          ],
          auditor: [
            { instanceId: "claude", model: "claude-1" },
            { instanceId: "codex", model: "gpt-1" },
            { instanceId: "codex", model: "gpt-2" },
            { instanceId: "codex", model: "gpt-3" },
            { instanceId: "codex", model: "gpt-4" },
          ],
        },
      },
    },
  });
  await expect
    .element(screen.getByRole("link", { name: "Open workflow run" }))
    .toHaveAttribute("href", "/workflows?env=local&run=started-run");
});

it("explains and blocks autonomous iteration before submitting when fewer than three instances are eligible", async () => {
  setup([
    makeProvider("codex", ["gpt-1", "gpt-2", "gpt-3", "gpt-4"], {
      supportsPlanInteractionMode: true,
    }),
    makeProvider("claude", ["claude-1"], { supportsPlanInteractionMode: true }),
  ]);
  const registry = AtomRegistry.make();
  using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <DispatchPage />
    </RegistryContext.Provider>,
  );

  await expect
    .element(screen.getByText("Autonomous iteration needs at least 3 eligible provider instances."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Start autonomous iteration" }))
    .toBeDisabled();
  expect(calls.handoff).not.toHaveBeenCalled();
});

it("previews cached upstream changes and explicitly fetches when applying a scan", async () => {
  setup();
  calls.scan.mockImplementation(async ({ input }: { input: UpstreamRadarScanInput }) =>
    AsyncResult.success({
      dryRun: input.dryRun === true,
      scannedSources: [source],
      createdCount: input.dryRun ? 0 : 1,
      duplicateCount: 0,
      candidates: [
        {
          sha: "1234567890abcdef",
          subject: "Handle stale cache entries",
          category: "bugfix",
          score: 7,
          filesChanged: 2,
          proposalId: input.dryRun ? null : pending.id,
          outcome: input.dryRun ? null : "created",
        },
      ],
    } satisfies UpstreamRadarScanResult),
  );
  const registry = AtomRegistry.make();
  using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <DispatchPage />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Upstream main", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Never scanned")).toBeVisible();
  await screen.getByRole("button", { name: "Preview scan" }).click();
  expect(calls.scan).toHaveBeenLastCalledWith({
    environmentId,
    input: { projectId, dryRun: true },
  });
  await expect.element(screen.getByText("Handle stale cache entries")).toBeVisible();
  await expect.element(screen.getByText("Bug fix")).toBeVisible();
  await expect.element(screen.getByText("Score 7")).toBeVisible();
  await expect.element(screen.getByText("Candidate", { exact: true })).toBeVisible();

  await screen.getByRole("button", { name: "Fetch and scan" }).click();
  expect(calls.scan).toHaveBeenLastCalledWith({
    environmentId,
    input: { projectId, fetch: true, dryRun: false },
  });
  await expect.element(screen.getByText("Proposal created")).toBeVisible();
});

it("switches environments and hides writes on a read-only connection", async () => {
  setup();
  using sources = vi.spyOn(upstreamRadar, "sources");
  const registry = AtomRegistry.make();
  using _cleanup = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <DispatchPage />
    </RegistryContext.Provider>,
  );

  await screen.getByRole("combobox", { name: "Environment" }).click();
  await page.getByRole("option", { name: "Remote" }).click();
  await expect
    .element(screen.getByRole("combobox", { name: "Choose a project" }))
    .toHaveTextContent("Remote checkout");
  expect(sources).toHaveBeenLastCalledWith({
    environmentId: remoteEnvironmentId,
    projectId: remoteProjectId,
  });
  await expect.element(screen.getByText("Upstream main", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Preview scan" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Retry iteration" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Preview consolidation" }))
    .not.toBeInTheDocument();
});
