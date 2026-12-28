import {
  AuthProvidersManageScope,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderInstanceOverridePatch,
  clearManagedQuickAuthOnSelect,
  consumeManagedQuickAuthState,
  INITIAL_MANAGED_QUICK_AUTH_STATE,
  requestManagedQuickAuthState,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";

describe("buildProviderInstanceOverridePatch", () => {
  const projectId = ProjectId.make("project-a");
  const instanceId = ProviderInstanceId.make("codex_work");

  it("writes the same choice to every checkout of the project", () => {
    const siblingId = ProjectId.make("project-a-worktree");
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [siblingId]: { newWorktreesStartFromOrigin: true },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId, siblingId], instanceId, false),
    ).toEqual({
      [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      [siblingId]: {
        newWorktreesStartFromOrigin: true,
        providerInstances: { [instanceId]: { enabled: false } },
      },
    });
  });

  it("resets the only override by clearing the whole project entry", () => {
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId], instanceId, undefined),
    ).toEqual({ [projectId]: null });
  });

  it("sends providerInstances: {} explicitly when clearing the last instance override leaves other keys", () => {
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          providerInstances: { [instanceId]: { enabled: true } },
        },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId], instanceId, undefined),
    ).toEqual({
      [projectId]: { newWorktreesStartFromOrigin: true, providerInstances: {} },
    });
  });
});

describe("remote operate access", () => {
  it("does not treat the old orchestration grant as provider management", () => {
    expect(
      resolveRemoteOperateAccess({
        session: {
          authenticated: true,
          scopes: ["orchestration:operate"],
          auth: { serverUpdateScope: "environment:maintain" },
        },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });

  it("accepts the orchestration grant from a server that predates providers:manage", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:operate"], auth: {} },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
  });
  it("derives access from the environment session's granted scopes", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: [AuthProvidersManageScope] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:read"] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: false },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });
});

describe("managed Codex quick-auth request sequence", () => {
  it("keeps seq monotonic across repeated clicks on the same instance and never replays after switching instances", () => {
    const codexA = ProviderInstanceId.make("codex-a");
    const codexB = ProviderInstanceId.make("codex-b");

    // 1st click on codexA -> seq 1 -> child consumes it (records lastConsumed = 1)
    let state = requestManagedQuickAuthState(INITIAL_MANAGED_QUICK_AUTH_STATE, codexA);
    expect(state.pending).toEqual({ instanceId: codexA, seq: 1 });
    let lastConsumedOnMountedChild = state.pending!.seq;
    state = consumeManagedQuickAuthState(state, codexA);
    expect(state.pending).toBeNull();

    // User cancels and clicks quick re-auth a 2nd time while staying on codexA -> seq must be 2 (> 1)
    state = requestManagedQuickAuthState(state, codexA);
    expect(state.pending).toEqual({ instanceId: codexA, seq: 2 });
    expect(state.pending!.seq).toBeGreaterThan(lastConsumedOnMountedChild);
    lastConsumedOnMountedChild = state.pending!.seq;
    state = consumeManagedQuickAuthState(state, codexA);
    expect(state.pending).toBeNull();

    // Switch away to codexB and switch back to codexA (child remounts with ref=0) -> no pending request to replay
    state = clearManagedQuickAuthOnSelect(state, codexB);
    state = clearManagedQuickAuthOnSelect(state, codexA);
    expect(state.pending).toBeNull();
    expect(lastConsumedOnMountedChild).toBe(2);
  });
});
