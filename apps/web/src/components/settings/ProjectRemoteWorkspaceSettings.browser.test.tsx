import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  type RemoteWorkspaceConfigureInput,
  RemoteWorkspaceRpcError,
  type RemoteWorkspaceProjectJobs,
  type RemoteWorkspaceSetProjectBindingInput,
  type RemoteWorkspaceStatus,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Redacted from "effect/Redacted";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { RemoteWorkspaceIndicator } from "../chat/RemoteWorkspaceIndicator";
import { ProjectRemoteWorkspaceSettings } from "./ProjectRemoteWorkspaceSettings";

const bridge = vi.hoisted(() => ({
  status: vi.fn(),
  projectTarget: vi.fn(),
  projectJobs: vi.fn(),
  bindingPermission: vi.fn(),
  configPermission: vi.fn(),
  canRead: vi.fn(),
  bind: vi.fn(),
  configure: vi.fn(),
}));

vi.mock("../../state/remoteWorkspace", () => ({
  remoteWorkspaceEnvironment: {
    status: bridge.status,
    projectTarget: bridge.projectTarget,
    projectJobs: bridge.projectJobs,
    setProjectBinding: Object.assign(bridge.bind, { permissionAtom: bridge.bindingPermission }),
    configure: Object.assign(bridge.configure, { permissionAtom: bridge.configPermission }),
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => bridge.canRead(),
  useEnvironmentScopeDenied: () => !bridge.canRead(),
}));

const environmentId = EnvironmentId.make("remote");
const projectId = ProjectId.make("project");
const member: SidebarProjectGroupMember = {
  environmentId,
  id: projectId,
  title: "Project",
  workspaceRoot: "/work/project",
  physicalProjectKey: "remote:/work/project",
  environmentLabel: "Server",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};
const endpoint = "https://webcodex.example.test";
const target = "agent:runner:project";
const emptyStatus: RemoteWorkspaceStatus = {
  configured: false,
  endpoint: null,
  patConfigured: false,
  configIssue: null,
  bindings: {},
};

function setup(status = emptyStatus, canWrite = true) {
  const registry = AtomRegistry.make();
  const permission = Atom.make(canWrite);
  const readStatus = Atom.make(AsyncResult.success(status));
  const loadJobs = vi.fn((): RemoteWorkspaceProjectJobs => ({
    jobs: [
      {
        jobId: "job-1",
        action: "test",
        status: "succeeded",
        createdAt: 1767225600,
        startedAt: 1767225601,
        endedAt: 1767225602,
      },
    ],
    truncated: false,
  }));
  const jobs = Atom.make(() => AsyncResult.success(loadJobs()));
  const projectTarget = Atom.make((get) => {
    const result = get(readStatus).value;
    return result.configured && result.bindings[projectId]
      ? { kind: "webcodex", target: result.bindings[projectId] }
      : { kind: "local" };
  });
  bridge.status.mockReset().mockReturnValue(readStatus);
  bridge.projectTarget.mockReset().mockReturnValue(projectTarget);
  bridge.projectJobs.mockReset().mockReturnValue(jobs);
  bridge.bindingPermission.mockReset().mockReturnValue(permission);
  bridge.configPermission.mockReset().mockReturnValue(permission);
  bridge.canRead.mockReset().mockReturnValue(true);
  bridge.bind
    .mockReset()
    .mockImplementation(async ({ input }: { input: RemoteWorkspaceSetProjectBindingInput }) => {
      const current = registry.get(readStatus).value;
      const nextSubpaths = { ...current.trustedSubpaths };
      if (
        input.target === null ||
        input.trustedSubpaths === null ||
        (input.trustedSubpaths !== undefined && input.trustedSubpaths.length === 0)
      ) {
        delete nextSubpaths[input.projectId];
      } else if (input.trustedSubpaths != null) {
        nextSubpaths[input.projectId] = [...input.trustedSubpaths];
      }
      const nextPrivateTerms = { ...current.privateTerms };
      if (input.target === null || input.privateTerms?.length === 0) {
        delete nextPrivateTerms[input.projectId];
      } else if (input.privateTerms !== undefined) {
        nextPrivateTerms[input.projectId] = input.privateTerms;
      }
      const next: RemoteWorkspaceStatus = {
        ...current,
        privateTerms: nextPrivateTerms,
        configured: current.configured,
        endpoint: current.endpoint,
        patConfigured: current.patConfigured,
        configIssue: current.configIssue,
        bindings: input.target === null ? {} : { [input.projectId]: input.target },
        trustedSubpaths: nextSubpaths,
      };
      registry.set(readStatus, AsyncResult.success(next));
      return AsyncResult.success(next);
    });
  bridge.configure
    .mockReset()
    .mockImplementation(async ({ input }: { input: RemoteWorkspaceConfigureInput }) => {
      const current = registry.get(readStatus).value;
      const savedEndpoint = input.action === "update" ? (input.endpoint ?? current.endpoint) : null;
      const patConfigured =
        input.action === "update" &&
        (input.pat === undefined
          ? savedEndpoint === current.endpoint && current.patConfigured
          : input.pat !== null);
      const next =
        input.action === "revoke"
          ? emptyStatus
          : {
              ...current,
              endpoint: savedEndpoint,
              patConfigured,
              configured: savedEndpoint !== null && patConfigured,
            };
      registry.set(readStatus, AsyncResult.success(next));
      return AsyncResult.success(next);
    });
  return {
    registry,
    readStatus,
    permission,
    loadJobs,
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it("configures, binds, refreshes jobs, and returns the checkout to local execution", async () => {
  using fixture = setup();
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <RemoteWorkspaceIndicator project={member} />
      <ProjectRemoteWorkspaceSettings members={[member]} />
    </RegistryContext.Provider>,
  );
  const workspaceLink = screen.getByRole("link", { name: /Open WebCodex settings/ });
  const jobs = screen.getByRole("table", { name: "Remote validation jobs" });
  const targetInput = screen.getByRole("textbox", { name: "WebCodex target" });
  await expect.element(screen.getByText("/work/project")).toBeVisible();
  await expect.element(workspaceLink).not.toBeInTheDocument();
  await expect.element(targetInput).toBeDisabled();
  expect(fixture.loadJobs).not.toHaveBeenCalled();

  await screen.getByRole("textbox", { name: "WebCodex endpoint URL" }).fill(endpoint);
  const pat = screen.getByLabelText("New WebCodex personal access token");
  await expect.element(pat).toHaveAttribute("type", "password");
  await pat.fill("test-secret");
  await screen.getByRole("button", { name: "Save WebCodex configuration" }).click();
  expect(bridge.configure).toHaveBeenCalledWith({
    environmentId,
    input: { action: "update", endpoint, expectedOrigin: null, pat: Redacted.make("test-secret") },
  });
  await expect.element(pat).toHaveValue("");
  await expect.element(screen.getByText("Configured", { exact: true })).toBeVisible();
  await targetInput.fill("runner:project");
  const save = screen.getByRole("button", { name: "Save target" });
  await expect.element(save).toBeDisabled();
  await targetInput.fill(target);
  await save.click();
  await expect.element(workspaceLink).toBeVisible();
  const linked = new URL(workspaceLink.element().getAttribute("href") ?? "", location.origin);
  expect(linked.pathname).toBe("/settings/projects");
  expect(linked.searchParams.get("checkout")).toBe(member.physicalProjectKey);
  expect(linked.hash).toBe("#project-remote-workspace");
  await expect.element(screen.getByText(target, { exact: true })).toBeVisible();
  await expect.element(jobs.getByText("job-1")).toBeVisible();
  await expect.element(jobs.getByText("succeeded")).toBeVisible();
  await expect.element(jobs.getByText("test", { exact: true })).toBeVisible();
  expect(jobs.element().querySelector('time[datetime="2026-01-01T00:00:00.000Z"]')).not.toBeNull();
  expect(fixture.loadJobs).toHaveBeenCalledOnce();
  await screen.getByRole("button", { name: "Refresh jobs" }).click();
  await vi.waitFor(() => expect(fixture.loadJobs).toHaveBeenCalledTimes(2));

  await screen.getByRole("button", { name: "Clear token" }).click();
  await expect.element(screen.getByText("Local directory")).toBeVisible();
  await expect.element(screen.getByText(target, { exact: true })).toBeVisible();
  await expect.element(jobs).not.toBeInTheDocument();
  await expect.element(workspaceLink).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Unbind target" }).click();
  await expect.element(targetInput).toHaveValue("");

  await targetInput.fill(target);
  await save.click();
  await expect.element(screen.getByText(target, { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Revoke WebCodex configuration" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Revoke configuration" }).click();
  await expect.element(targetInput).toBeDisabled();
  await expect.element(targetInput).toHaveValue("");
  await expect.element(screen.getByText(endpoint, { exact: true })).not.toBeInTheDocument();
});

it("keeps job inspection available when write permission is lost", async () => {
  using fixture = setup({
    ...emptyStatus,
    configured: true,
    endpoint,
    patConfigured: true,
    bindings: { [projectId]: target },
  });
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <ProjectRemoteWorkspaceSettings members={[member]} />
    </RegistryContext.Provider>,
  );
  const save = screen.getByRole("button", { name: "Save target" });
  await expect.element(save).toBeVisible();
  await act(() => fixture.registry.set(fixture.permission, false));
  await expect.element(save).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Unbind target" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByLabelText("New WebCodex personal access token"))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /Revoke WebCodex/ }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Refresh jobs" })).toBeEnabled();
  await expect.element(screen.getByRole("table")).toBeVisible();
  expect(bridge.bind).not.toHaveBeenCalled();
  expect(bridge.configure).not.toHaveBeenCalled();
});

it("clears a stale token draft and keeps the origin conflict visible", async () => {
  using fixture = setup({ ...emptyStatus, endpoint, configured: true, patConfigured: true });
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <ProjectRemoteWorkspaceSettings members={[member]} />
    </RegistryContext.Provider>,
  );
  const error = new RemoteWorkspaceRpcError({ reason: "origin_conflict" });
  const nextEndpoint = "https://replacement.example.test";
  bridge.configure.mockImplementationOnce(async () => {
    fixture.registry.set(
      fixture.readStatus,
      AsyncResult.success({
        ...emptyStatus,
        endpoint: nextEndpoint,
      }),
    );
    return AsyncResult.failure(Cause.fail(error));
  });
  const pat = screen.getByLabelText("New WebCodex personal access token");
  await pat.fill("old-origin-token");
  await screen.getByRole("button", { name: "Save WebCodex configuration" }).click();
  await expect.element(pat).toHaveValue("");
  await expect.element(screen.getByRole("alert")).toHaveTextContent(error.message);
  await expect
    .element(screen.getByRole("textbox", { name: "WebCodex endpoint URL" }))
    .toHaveValue(nextEndpoint);
});

it("configures, validates, and clears per-project trusted subdirectories", async () => {
  using fixture = setup({
    ...emptyStatus,
    endpoint,
    configured: true,
    patConfigured: true,
    bindings: { [projectId]: target },
  });
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <ProjectRemoteWorkspaceSettings members={[member]} />
    </RegistryContext.Provider>,
  );
  const save = screen.getByRole("button", { name: "Save target" });
  const subpathsInput = screen.getByRole("textbox", { name: "Trusted subdirectories (optional)" });
  await expect.element(screen.getByText("Entire bound project root")).toBeVisible();
  await expect.element(save).toBeDisabled();

  await subpathsInput.fill("../outside");
  await expect.element(subpathsInput).toHaveAttribute("aria-invalid", "true");
  await expect
    .element(screen.getByText(/without leading slashes or parent segments/i))
    .toBeVisible();
  await expect.element(save).toBeDisabled();

  await subpathsInput.fill("packages/app, packages/shared");
  await expect.element(save).toBeEnabled();
  await save.click();
  expect(bridge.bind).toHaveBeenCalledWith({
    environmentId,
    input: {
      projectId,
      target,
      expectedOrigin: endpoint,
      trustedSubpaths: ["packages/app", "packages/shared"],
    },
  });
  await expect.element(screen.getByText("packages/app, packages/shared")).toBeVisible();

  await subpathsInput.fill("");
  await expect.element(save).toBeEnabled();
  await save.click();
  expect(bridge.bind).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      projectId,
      target,
      expectedOrigin: endpoint,
      trustedSubpaths: [],
    },
  });
  await expect.element(screen.getByText("Entire bound project root")).toBeVisible();
});

it("saves and clears per-project private terms in full mode", async () => {
  using fixture = setup({
    ...emptyStatus,
    endpoint,
    configured: true,
    patConfigured: true,
    bindings: { [projectId]: target },
    modes: { [projectId]: "full" },
    privateTerms: { [projectId]: ["old term"] },
  });
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <ProjectRemoteWorkspaceSettings members={[member]} />
    </RegistryContext.Provider>,
  );
  const terms = screen.getByRole("textbox", { name: "Private terms" });
  const save = screen.getByRole("button", { name: "Save target" });
  await expect.element(terms).toHaveValue("old term");
  await terms.fill("short\nnew private term\nshort");
  await save.click();
  expect(bridge.bind).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      projectId,
      target,
      expectedOrigin: endpoint,
      privateTerms: ["short", "new private term"],
    },
  });
  await expect.element(terms).toHaveValue("short\nnew private term");
  await terms.fill("");
  await save.click();
  expect(bridge.bind).toHaveBeenLastCalledWith({
    environmentId,
    input: { projectId, target, expectedOrigin: endpoint, privateTerms: [] },
  });
  await expect.element(terms).toHaveValue("");
  await expect.element(save).toBeDisabled();
});
