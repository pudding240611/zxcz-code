import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  type RemoteWorkspaceStatus,
  type WebCodexHubStatus,
  type WebCodexPairingResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { RemoteWorkspaceSection } from "./RemoteWorkspaceSection";

const remoteWorkspaceMocks = vi.hoisted(() => ({
  status: vi.fn(),
  hubStatus: vi.fn(),
  hubRunnersAndProjects: vi.fn(),
  configure: vi.fn(),
  setProjectBinding: vi.fn(),
  hubConfigure: vi.fn(),
  hubStart: vi.fn(),
  hubStop: vi.fn(),
  hubInstallOrUpgrade: vi.fn(),
  hubCreatePairingCode: vi.fn(),
}));

function Container({ children }: { children?: ReactNode }) {
  return <div>{children}</div>;
}

vi.mock("react-native", () => ({ View: Container }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: Container,
  AppTextInput: () => null,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../../components/ui/Dialog", () => ({
  alert: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock("./SettingsSection", () => ({ SettingsSection: Container }));
vi.mock("../../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    activeEnvironmentTimeZoneAtom: Atom.make("UTC"),
    environmentServerConfigsAtom: Atom.make(new Map()),
  };
});
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));
vi.mock("../../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock("../../../state/remoteWorkspace", async () => {
  const { Atom } = await import("effect/reactivity");
  const allow = Atom.make(true);
  return {
    remoteWorkspaceEnvironment: {
      status: remoteWorkspaceMocks.status,
      hubStatus: remoteWorkspaceMocks.hubStatus,
      hubRunnersAndProjects: remoteWorkspaceMocks.hubRunnersAndProjects,
      configure: Object.assign(remoteWorkspaceMocks.configure, { permissionAtom: () => allow }),
      setProjectBinding: Object.assign(remoteWorkspaceMocks.setProjectBinding, {
        permissionAtom: () => allow,
      }),
      hubConfigure: remoteWorkspaceMocks.hubConfigure,
      hubStart: remoteWorkspaceMocks.hubStart,
      hubStop: remoteWorkspaceMocks.hubStop,
      hubInstallOrUpgrade: remoteWorkspaceMocks.hubInstallOrUpgrade,
      hubCreatePairingCode: remoteWorkspaceMocks.hubCreatePairingCode,
      projectJobs: vi.fn(),
    },
  };
});

it("shows both macOS and Linux VPS pairing commands with platform labels", async () => {
  const environmentId = EnvironmentId.make("remote");
  const status: RemoteWorkspaceStatus = {
    configured: true,
    endpoint: "http://127.0.0.1:18420",
    patConfigured: true,
    configIssue: null,
    bindings: {},
  };
  const hubStatus: WebCodexHubStatus = {
    state: "running",
    enabled: true,
    useManagedHub: true,
    installed: true,
    installedVersion: "0.5.11",
    latestVersion: "0.5.11",
    binaryPath: "/tmp/webcodex",
    listenHost: "127.0.0.1",
    port: 18420,
    listenAddress: "127.0.0.1:18420",
    loopbackEndpoint: "http://127.0.0.1:18420",
    runnerEndpoint: "https://hub.example.ts.net",
    runnerAdvertiseUrl: "https://hub.example.ts.net",
    username: "t3code",
    pid: 1234,
    startedAt: "2026-12-08T00:00:00.000Z",
    lastError: null,
    recentLogs: [],
    patProvisioned: true,
  };
  const pairingResult: WebCodexPairingResult = {
    pairingCode: "wc_pair_mobile_123456",
    expiresAt: "2099-01-01T00:05:00.000Z",
    ttlSecs: 300,
    username: "t3code",
    runnerEndpoint: "https://hub.example.ts.net",
    macCommand:
      "webcodex login https://hub.example.ts.net --code wc_pair_mobile_123456 && webcodex runner start",
    linuxCommand:
      "webcodex login https://hub.example.ts.net --code wc_pair_mobile_123456 && webcodex runner install && webcodex runner start",
  };

  remoteWorkspaceMocks.status.mockReturnValue(Atom.make(AsyncResult.success(status)));
  remoteWorkspaceMocks.hubStatus.mockReturnValue(Atom.make(AsyncResult.success(hubStatus)));
  remoteWorkspaceMocks.hubRunnersAndProjects.mockReturnValue(
    Atom.make(AsyncResult.success({ runners: [], projects: [] })),
  );
  remoteWorkspaceMocks.hubCreatePairingCode.mockResolvedValue(AsyncResult.success(pairingResult));

  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <RemoteWorkspaceSection
            environment={{ environmentId, label: "VPS" }}
            projects={[]}
            showProjectHint={false}
          />
        </RegistryContext.Provider>,
      );
    });

    const pairButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Generate pairing code",
    );
    expect(pairButton).toBeDefined();

    await act(async () => {
      pairButton!.click();
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Pairing code · wc_pair_mobile_123456");
    expect(text).toContain("macOS runner enroll");
    expect(text).toContain(pairingResult.macCommand);
    expect(text).toContain("Linux VPS runner enroll");
    expect(text).toContain(pairingResult.linuxCommand);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
