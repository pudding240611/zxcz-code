import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";
import type { ScopedSettingsPatch } from "./scopedSettings";

const state = vi.hoisted(() => ({
  codexId: "codex" as ProviderInstanceId,
  enabled: false,
  autoAdaptEffort: true,
  primaryOrchestrator: null as { instanceId: ProviderInstanceId; model: string } | null,
  primaryOrchestratorFallbacks: [] as Array<{ instanceId: ProviderInstanceId; model: string }>,
  roleBindings: {} as Record<
    string,
    {
      primary: { instanceId: ProviderInstanceId; model: string };
      fallbacks?: Array<{ instanceId: ProviderInstanceId; model: string }>;
    }
  >,
  mixed: false,
  updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
}));

const codexId = ProviderInstanceId.make(state.codexId);
const codexDriver = ProviderDriverKind.make("codex");

const sampleProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: codexId,
    driver: codexDriver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T10:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      { slug: "gpt-5.4", name: "GPT 5.4", isCustom: false, capabilities: null },
      { slug: "gpt-6-astra", name: "GPT 6 Astra", isCustom: false, capabilities: null },
    ],
  },
];

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    modelOrchestration: {
      enabled: state.enabled,
      autoAdaptEffort: state.autoAdaptEffort,
      primaryOrchestrator: state.primaryOrchestrator,
      primaryOrchestratorFallbacks: state.primaryOrchestratorFallbacks,
      roleBindings: state.roleBindings,
    },
  })) as never,
  useScopedSettingsMixed: () => state.mixed,
  useScopedSettingSource: () => "environment" as const,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => {
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts/settings");
  const serverConfig = {
    settings: DEFAULT_SERVER_SETTINGS,
    environment: { platform: "linux", hostname: "localhost", capabilities: {} },
  };
  const targetEnv = {
    environmentId: state.codexId,
    serverConfig,
  };
  const scopeValue = {
    scope: { kind: "all" as const, members: [] },
    target: { environmentId: state.codexId, projectId: null },
    targets: [
      {
        environmentId: state.codexId,
        projectId: null,
        settings: DEFAULT_SERVER_SETTINGS,
        sources: {},
      },
    ],
    connectedEnvironments: [targetEnv],
    environment: targetEnv,
    overridingProjects: [],
    deviceOnly: false,
  };
  return {
    ...(await original()),
    useSettingsScope: (() => scopeValue) as never,
    useOptionalSettingsScope: (() => scopeValue) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: state.codexId,
        serverConfig: {
          settings: DEFAULT_SERVER_SETTINGS,
          environment: { platform: "linux", hostname: "localhost", capabilities: {} },
        },
      },
    ],
  })) as never,
  useEnvironmentProviders: (() => new Map([[state.codexId, sampleProviders]])) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
  useEnvironmentsWithScope: (() => new Set([state.codexId])) as never,
}));

import { ModelOrchestrationSettingsSection } from "./ModelOrchestrationSettingsSection";

describe("ModelOrchestrationSettingsSection", () => {
  it("toggles multi-model orchestration and self-learning effort pacing", async () => {
    state.enabled = false;
    state.autoAdaptEffort = true;
    state.updateSettings.mockReset();

    await using _screen = await render(<ModelOrchestrationSettingsSection />);

    await page.getByRole("switch", { name: "Role-based multi-model orchestration" }).click();
    expect(state.updateSettings).toHaveBeenCalledWith({
      modelOrchestration: { enabled: true },
    });

    await page.getByRole("switch", { name: "Self-learning quota and effort pacing" }).click();
    expect(state.updateSettings).toHaveBeenLastCalledWith({
      modelOrchestration: { autoAdaptEffort: false },
    });
  });

  it("shows primary orchestrator and specialist role controls when enabled", async () => {
    state.enabled = true;
    state.autoAdaptEffort = true;
    state.primaryOrchestrator = { instanceId: codexId, model: "gpt-5.4" };
    state.roleBindings = {
      review: { primary: { instanceId: codexId, model: "gpt-6-astra" } },
    };
    state.updateSettings.mockReset();

    await using _screen = await render(<ModelOrchestrationSettingsSection />);

    await expect.element(page.getByText("Primary orchestrator model")).toBeVisible();
    await expect.element(page.getByText("Review specialist")).toBeVisible();
    await page.getByRole("button", { name: "Reset Review specialist to inherit" }).click();
    expect(state.updateSettings).toHaveBeenCalledWith({
      modelOrchestration: { roleBindingPatches: { review: null } },
    });
  });

  it("hides primary fallbacks when primary is default and clears them on primary reset", async () => {
    state.enabled = true;
    state.primaryOrchestrator = null;
    state.primaryOrchestratorFallbacks = [];
    state.roleBindings = {};
    state.updateSettings.mockReset();

    const { rerender } = await render(<ModelOrchestrationSettingsSection />);
    await expect.element(page.getByText("Fallback models")).not.toBeInTheDocument();

    state.primaryOrchestrator = { instanceId: codexId, model: "gpt-5.4" };
    state.primaryOrchestratorFallbacks = [{ instanceId: codexId, model: "gpt-6-astra" }];
    await rerender(<ModelOrchestrationSettingsSection />);

    await expect.element(page.getByText("Fallback models")).toBeVisible();
    await page.getByRole("button", { name: "Reset primary orchestrator model to default" }).click();
    expect(state.updateSettings).toHaveBeenCalledWith({
      modelOrchestration: { primaryOrchestrator: null, primaryOrchestratorFallbacks: [] },
    });
  });
});
