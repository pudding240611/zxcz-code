import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  OptimizationProposalId,
  ProjectId,
  type OptimizationProposalDetail,
  type OptimizationProposalSubmitInput,
  type OptimizationProposalTriageInput,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { OptimizationProposalsSection } from "./OptimizationProposalsSection";

const proposals = vi.hoisted(() => ({
  list: vi.fn(),
  detail: vi.fn(),
  submit: vi.fn(),
  triage: vi.fn(),
}));

function Row(props: { label: string; description?: string; onPress: () => void }) {
  return (
    <button type="button" aria-label={props.label} onClick={props.onPress}>
      {props.label} {props.description}
    </button>
  );
}
function Container({ children }: { children: ReactNode }) {
  return <div>{children}</div>;
}

vi.mock("react-native", () => ({ View: Container, Pressable: Container }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../../components/ui/Button", () => ({ Button: Row }));
vi.mock("../../../components/ui/Chip", () => ({ Chip: Row }));
vi.mock("../../../components/ui/ListActionRow", () => ({ ListActionRow: Row }));
vi.mock("../../../components/ui/ListToggleRow", () => ({ ListToggleRow: () => null }));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: Container,
  AppTextInput: (props: { accessibilityLabel: string; onChangeText: (value: string) => void }) => (
    <input
      aria-label={props.accessibilityLabel}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../../components/ui/Menu", () => ({
  Menu: (props: {
    title: string;
    children: ReactNode;
    actions: readonly { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div aria-label={props.title}>
      {props.children}
      {props.actions.map((action) => (
        <button
          key={action.id}
          type="button"
          aria-label={action.title}
          onClick={() => props.onPressAction({ nativeEvent: { event: action.id } })}
        />
      ))}
    </div>
  ),
}));
vi.mock("./SettingsSection", () => ({ SettingsSection: Container }));
vi.mock("../../threads/useOpenThreadLink", () => ({ useOpenThreadLink: () => () => undefined }));
vi.mock("../../../state/entities", () => ({ useEnvironmentServerConfig: () => null }));
vi.mock("../../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));
vi.mock("../../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../../state/optimizationProposals", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  const deny = Atom.make(false);
  return {
    optimizationProposals: {
      list: proposals.list,
      detail: proposals.detail,
      submit: Object.assign(proposals.submit, { permissionAtom: () => allow }),
      triage: Object.assign(proposals.triage, { permissionAtom: () => allow }),
      handoff: { permissionAtom: () => deny },
      pullMuse: { permissionAtom: () => deny },
    },
  };
});

it("uses the native priority menu when submitting and reprioritizing a proposal", async () => {
  const environmentId = EnvironmentId.make("remote");
  const projectId = ProjectId.make("project");
  const id = OptimizationProposalId.make("proposal");
  const timestamp = "2026-11-01T00:00:00Z";
  const member = {
    id: projectId,
    environmentId,
    title: "Project",
    workspaceRoot: "/repo",
    repositoryIdentity: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    defaultModelSelection: null,
    scripts: [],
  } satisfies EnvironmentProject;
  const proposal = {
    id,
    projectId,
    title: "Cache builds",
    body: "Reuse artifacts.",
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
  proposals.list.mockReturnValue(list);
  proposals.detail.mockReturnValue(detail);
  proposals.submit.mockImplementation(
    async ({ input }: { input: OptimizationProposalSubmitInput }) => {
      const submitted = { ...proposal, title: input.title, priority: 3 };
      registry.set(detail, AsyncResult.success(submitted));
      return AsyncResult.success({ outcome: "created", proposal: submitted });
    },
  );
  proposals.triage.mockImplementation(
    async ({ input }: { input: OptimizationProposalTriageInput }) => {
      const updated = { ...proposal, priority: input.priority ?? 1, revision: 5 };
      registry.set(detail, AsyncResult.success(updated));
      return AsyncResult.success(updated);
    },
  );

  const container = document.createElement("div");
  const root = createRoot(container);
  const click = (label: string) =>
    act(async () =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(),
    );
  const fill = (label: string, value: string) => {
    const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const testGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
  const previous = testGlobal.IS_REACT_ACT_ENVIRONMENT;
  testGlobal.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <OptimizationProposalsSection member={member} />
        </RegistryContext.Provider>,
      ),
    );
    await click("Optimization proposals");
    expect(container.querySelector('button[aria-label="Cache builds"]')?.textContent).toContain(
      "Priority 1",
    );
    await click("Submit proposal");
    await act(async () => fill("Proposal title", "Cache from mobile"));
    await act(async () => fill("Proposal description", "Reuse mobile artifacts."));
    await click("Priority 3");
    await act(async () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-label="Submit proposal"]'),
      )
        .at(-1)!
        .click(),
    );
    expect(proposals.submit).toHaveBeenCalledWith({
      environmentId,
      input: {
        projectId,
        title: "Cache from mobile",
        body: "Reuse mobile artifacts.",
        priority: 3,
      },
    });
    await click("Priority 0");
    expect(proposals.triage).toHaveBeenCalledWith({
      environmentId,
      input: {
        projectId,
        proposalId: id,
        expectedRevision: 4,
        disposition: "accepted",
        priority: 0,
      },
    });
    expect(container.textContent).toContain("Priority 0");
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    testGlobal.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
