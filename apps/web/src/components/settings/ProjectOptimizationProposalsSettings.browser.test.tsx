import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  OptimizationProposalId,
  ProjectId,
  type OptimizationProposalDetail,
  type OptimizationProposalSubmitInput,
  type OptimizationProposalTriageInput,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { ProjectOptimizationProposalsSettings } from "./ProjectOptimizationProposalsSettings";

const actions = vi.hoisted(() => ({
  list: vi.fn(),
  detail: vi.fn(),
  submit: vi.fn(),
  triage: vi.fn(),
}));

vi.mock("../../state/optimizationProposals", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const deny = Atom.make(false);
  return {
    optimizationProposals: {
      list: actions.list,
      detail: actions.detail,
      submit: Object.assign(actions.submit, { permissionAtom: () => allow }),
      triage: Object.assign(actions.triage, { permissionAtom: () => allow }),
      handoff: { permissionAtom: () => deny },
      pullMuse: { permissionAtom: () => deny },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));

it("displays priority and sends the selected priority and revision to the operator commands", async () => {
  const environmentId = EnvironmentId.make("remote");
  const projectId = ProjectId.make("project");
  const id = OptimizationProposalId.make("proposal-1");
  const timestamp = "2026-11-01T00:00:00Z";
  const member = {
    environmentId,
    id: projectId,
    physicalProjectKey: "remote:project",
    workspaceRoot: "/workspace/project",
    environmentLabel: "Remote",
    title: "Project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies SidebarProjectGroupMember;
  const proposal = {
    id,
    projectId,
    title: "Cached artifacts",
    body: "Reuse build artifacts.",
    disposition: "accepted",
    priority: 1,
    revision: 4,
    createdAt: timestamp,
    updatedAt: timestamp,
    evidence: [],
    provenance: [],
    handoffs: [],
    hasMoreProvenance: false,
    hasMoreHandoffs: false,
  } satisfies OptimizationProposalDetail;
  const registry = AtomRegistry.make();
  const list = Atom.make(AsyncResult.success({ proposals: [proposal] }));
  const detail = Atom.make(AsyncResult.success<OptimizationProposalDetail>(proposal));
  actions.list.mockReturnValue(list);
  actions.detail.mockReturnValue(detail);
  actions.submit.mockImplementation(
    async ({ input }: { input: OptimizationProposalSubmitInput }) => {
      registry.set(detail, AsyncResult.success({ ...proposal, title: input.title, priority: 3 }));
      return AsyncResult.success({ outcome: "created", proposal });
    },
  );
  actions.triage.mockImplementation(
    async ({ input }: { input: OptimizationProposalTriageInput }) => {
      const updated = { ...proposal, priority: input.priority ?? 1, revision: 5 };
      registry.set(detail, AsyncResult.success(updated));
      return AsyncResult.success(updated);
    },
  );
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ProjectOptimizationProposalsSettings members={[member]} />
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("button", { name: /Cached artifacts.*Priority 1/ }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Submit proposal" }).click();
  await screen.getByRole("textbox", { name: "Proposal title" }).fill("Reuse build cache");
  await screen.getByRole("textbox", { name: "Proposal description" }).fill("Save the artifacts.");
  await screen.getByRole("combobox", { name: "Priority" }).click();
  await page.getByRole("option", { name: "Priority 3" }).click();
  await screen.getByRole("button", { name: "Submit proposal", exact: true }).last().click();
  expect(actions.submit).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, title: "Reuse build cache", body: "Save the artifacts.", priority: 3 },
  });

  const dialog = page.getByRole("dialog");
  const priority = dialog.getByRole("combobox", { name: "Priority" });
  await expect.element(priority).toHaveTextContent("Priority 3");
  await priority.click();
  await page.getByRole("option", { name: "Priority 0" }).click();
  expect(actions.triage).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, proposalId: id, expectedRevision: 4, disposition: "accepted", priority: 0 },
  });
  await expect.element(priority).toHaveTextContent("Priority 0");
});
