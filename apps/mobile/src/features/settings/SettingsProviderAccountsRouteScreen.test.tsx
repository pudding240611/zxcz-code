import * as NodeModule from "node:module";
import {
  BearerConnectionTarget,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../../state/environments";
import type { SettingsTarget } from "./settings-environment-filter";

const { Children, mocks, providersAtomToken } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  providersAtomToken: Symbol("providersByEnvironmentAtom"),
  mocks: {
    availableTargets: [] as SettingsTarget[],
    selectedTargets: [] as SettingsTarget[],
    filterChangeVersion: 0,
    allEnvironments: [] as EnvironmentPresentation[],
    providersByEnvironment: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
    onReconnectEnvironment: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: Children,
  TextInput: () => null,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === providersAtomToken ? mocks.providersByEnvironment : true,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span data-testid="loading-indicator">Loading</span>,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRowLayout", () => ({ ListRowLayout: Children }));
vi.mock("../../components/ui/Menu", () => ({ Menu: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.allEnvironments }),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { providersByEnvironmentAtom: providersAtomToken },
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => null }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providerAuthState: () => ({}),
    startProviderAuth: {},
    respondProviderAuth: {},
    completeProviderAuth: {},
    cancelProviderAuth: {},
    logoutProviderAuth: {},
    removeProviderAuthMethod: { permissionAtom: () => ({}) },
    mutateProviderInstance: { permissionAtom: () => ({}) },
    refreshProviders: { permissionAtom: () => ({}) },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (targets: ReadonlyArray<{ readonly environmentId: EnvironmentId }>) =>
    new Set(targets.map((target) => target.environmentId)),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({ onReconnectEnvironment: mocks.onReconnectEnvironment }),
}));
vi.mock("../usage/LocalUsageEstimate", () => ({ LocalUsageEstimate: () => null }));
vi.mock("../usage/UsageLimitsSection", () => ({ AccountLimits: () => null }));
vi.mock("./ClaudeAccounts", () => ({
  AddClaudeAccount: () => null,
  ClaudeAccount: ({ provider }: { readonly provider: ServerProvider }) => (
    <div>{provider.displayName ?? provider.instanceId}</div>
  ),
}));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({ title: "Filter", icon: "line.3", items: [] }),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({
    title,
    children,
  }: {
    readonly title: string;
    readonly children?: ReactNode;
  }) => (
    <section data-section={title}>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    availableTargets: mocks.availableTargets,
    selectedTargets: mocks.selectedTargets,
    filterChangeVersion: mocks.filterChangeVersion,
  }),
}));

import { settingsLinkAction } from "./settings-navigation";
import { SettingsProviderAccountsRouteScreen } from "./SettingsProviderAccountsRouteScreen";

const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};
const { StackRouter } = NodeModule.createRequire(
  requireFromNative.resolve("@react-navigation/core/package.json"),
)("@react-navigation/routers") as {
  readonly StackRouter: typeof import("@react-navigation/native").StackRouter;
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const envOffline = EnvironmentId.make("env-offline");
const envOnline = EnvironmentId.make("env-online");
const codexInstanceId = ProviderInstanceId.make("codex");

function makeEnvironment(
  environmentId: EnvironmentId,
  label: string,
  connection: EnvironmentConnectionPresentation,
  serverConfig: EnvironmentPresentation["serverConfig"] = null,
): EnvironmentPresentation {
  return {
    environmentId,
    label,
    displayUrl: "http://192.0.2.20:3773",
    relayManaged: false,
    entry: {
      target: new BearerConnectionTarget({
        connectionId: `conn-${environmentId}`,
        environmentId,
        label,
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection,
    serverConfig,
    refusedRouteIds: [],
  };
}

function makeOnlineTarget(environmentId: EnvironmentId, label: string): SettingsTarget {
  return makeEnvironment(environmentId, label, { phase: "connected", error: null, traceId: null }, {
    environment: { environmentId, capabilities: {} },
    managedPolicy: null,
    settings: DEFAULT_SERVER_SETTINGS,
    usageLimitSources: [],
  } as unknown as SettingsTarget["serverConfig"]) as SettingsTarget;
}

function makeProvider(instanceId: ProviderInstanceId, displayName: string): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.99.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-28T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

beforeEach(() => {
  mocks.availableTargets = [];
  mocks.selectedTargets = [];
  mocks.filterChangeVersion = 0;
  mocks.allEnvironments = [];
  mocks.providersByEnvironment = new Map();
  mocks.onReconnectEnvironment.mockReset();
});

describe("SettingsProviderAccountsRouteScreen", () => {
  it("re-locks to an offline target when the same external deep link is opened again after changing the environment filter", () => {
    const onlineTarget = makeOnlineTarget(envOnline, "Online Workstation");
    const offlineEnv = makeEnvironment(envOffline, "Offline Laptop", {
      phase: "offline",
      error: null,
      traceId: null,
    });
    mocks.availableTargets = [onlineTarget];
    mocks.selectedTargets = [onlineTarget];
    mocks.allEnvironments = [onlineTarget, offlineEnv];
    mocks.providersByEnvironment = new Map([
      [envOnline, [makeProvider(codexInstanceId, "Online Codex")]],
    ]);

    const screens = {
      Home: "",
      Settings: "settings",
      SettingsProviderAccounts: "settings/provider-accounts",
    };
    const router = StackRouter({});
    const options = { routeNames: Object.keys(screens), routeParamList: {}, routeGetIdList: {} };
    let navState = router.getRehydratedState({ index: 0, routes: [{ name: "Home" }] }, options);

    const openExternalDeepLink = () => {
      const link = getStateFromPath(
        `settings/provider-accounts?environmentId=${envOffline}&instanceId=${codexInstanceId}`,
        { initialRouteName: "Home", screens },
      )!;
      const action = settingsLinkAction(link, navState)!;
      const next = router.getStateForAction(navState, action, options)!;
      navState = next.stale === false ? next : router.getRehydratedState(next, options);
      return navState.routes.at(-1)!.params as {
        readonly environmentId?: EnvironmentId;
        readonly instanceId?: ProviderInstanceId;
        readonly focusNonce?: number;
      };
    };

    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    // 1. Open external deep link -> locks onto Offline Laptop and never leaks Online Workstation.
    const firstParams = openExternalDeepLink();
    act(() => root.render(<SettingsProviderAccountsRouteScreen route={{ params: firstParams }} />));
    expect(container.textContent).toContain("Offline Laptop");
    expect(container.textContent).toContain("Offline");
    expect(container.textContent).not.toContain("Online Workstation");

    // 2. User manually changes environment filter -> releases focus lock and shows filtered target.
    mocks.filterChangeVersion = 1;
    act(() => root.render(<SettingsProviderAccountsRouteScreen route={{ params: firstParams }} />));
    expect(container.textContent).toContain("Online Workstation");
    expect(container.textContent).not.toContain("Offline Laptop");

    // 3. Re-opening the exact same external deep link generates a fresh focusNonce and re-locks.
    const secondParams = openExternalDeepLink();
    expect(secondParams.focusNonce).toBeDefined();
    expect(secondParams.focusNonce).not.toBe(firstParams.focusNonce);
    act(() =>
      root.render(<SettingsProviderAccountsRouteScreen route={{ params: secondParams }} />),
    );
    expect(container.textContent).toContain("Offline Laptop");
    expect(container.textContent).toContain("Offline");
    expect(container.textContent).not.toContain("Online Workstation");
  });

  it("shows accurate status and gates Reconnect for pending approval, incompatible, loading config, and offline targets", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const renderTarget = (env: EnvironmentPresentation | null, focusNonce: number) => {
      mocks.allEnvironments = env ? [env] : [];
      act(() =>
        root.render(
          <SettingsProviderAccountsRouteScreen
            route={{
              params: { environmentId: envOffline, instanceId: codexInstanceId, focusNonce },
            }}
          />,
        ),
      );
    };

    // Pending approval: shows approval instructions, no Reconnect button.
    renderTarget(
      makeEnvironment(envOffline, "Lab Mac", {
        phase: "reconnecting",
        error: "Approve code 918273 on Lab Mac",
        traceId: null,
        awaitingApproval: true,
      }),
      1,
    );
    expect(container.textContent).toContain("Waiting for approval");
    expect(container.textContent).toContain("Approve code 918273 on Lab Mac");
    expect(container.textContent).not.toContain("Offline");
    expect(container.querySelector("button")).toBeNull();

    // Incompatible server version: shows incompatibility reason, no Reconnect button.
    renderTarget(
      makeEnvironment(envOffline, "Lab Mac", {
        phase: "unsupported",
        error: "Server version is too old.",
        traceId: null,
      }),
      2,
    );
    expect(container.textContent).toContain("Client not supported");
    expect(container.textContent).toContain("Server version is too old.");
    expect(container.textContent).not.toContain("Offline");
    expect(container.querySelector("button")).toBeNull();

    // Connected, waiting on config snapshot: shows loading spinner, no Reconnect button.
    renderTarget(
      makeEnvironment(envOffline, "Lab Mac", {
        phase: "connected",
        error: null,
        traceId: null,
      }),
      3,
    );
    expect(container.textContent).toContain("Loading provider settings…");
    expect(container.querySelector('[data-testid="loading-indicator"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Offline");
    expect(container.querySelector("button")).toBeNull();

    // Offline target: offers Reconnect and triggers reconnect for focused environment.
    renderTarget(
      makeEnvironment(envOffline, "Lab Mac", {
        phase: "offline",
        error: null,
        traceId: null,
      }),
      4,
    );
    expect(container.textContent).toContain("Offline");
    const reconnectButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Reconnect",
    );
    expect(reconnectButton).toBeDefined();
    act(() => reconnectButton!.click());
    expect(mocks.onReconnectEnvironment).toHaveBeenCalledWith(envOffline);
  });
});
