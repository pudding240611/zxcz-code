import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ServerProvider,
} from "@t3tools/contracts";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const queryState = vi.hoisted(() => ({
  data: undefined as ProviderAuthState | undefined,
  error: null as string | null,
  refresh: vi.fn(),
}));
const providersState = vi.hoisted(() => ({
  providers: [] as ReadonlyArray<ServerProvider>,
}));
const commandState = vi.hoisted(() => ({
  startHandler: vi.fn<() => Promise<{ readonly _tag: "Success" } | { readonly _tag: "Failure" }>>(),
}));

const providersAtomToken = vi.hoisted(() => ({ __mockProvidersAtom: true }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => providersAtomToken) as never,
    },
  };
});
vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === providersAtomToken
        ? providersState.providers
        : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(
            atom,
            ...rest,
          )) as typeof actual.useAtomValue,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: queryState.data,
    error: queryState.error,
    refresh: queryState.refresh,
    loading: false,
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => () => commandState.startHandler()) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({
    dialogs: { confirm: vi.fn(async () => true) },
    shell: { openExternal: vi.fn(async () => {}) },
  })) as never,
}));

import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { ProviderWizardAuthenticationStep } from "./ProviderWizardAuthenticationStep";

const envId = EnvironmentId.make("env-local");
const codexId = ProviderInstanceId.make("codex");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    provider: "codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "warning",
    auth: { status: "unauthenticated" },
    checkedAt: "2026-12-28T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: {
      canAuthenticate: true,
      canInstall: true,
    },
    ...overrides,
  } as ServerProvider;
}

describe("ProviderWizardAuthenticationStep query error recovery", () => {
  it("offers Retry on initial auth-state query failure and mounts sign-in controls after recovery", async () => {
    const provider = makeProvider();
    providersState.providers = [provider];
    queryState.data = undefined;
    queryState.error = "Could not load provider sign-in status.";
    queryState.refresh = vi.fn();

    await using screen = await render(
      <ProviderWizardAuthenticationStep
        environmentId={envId}
        environmentLabel="Local"
        instanceId={codexId}
        onFinish={() => {}}
      />,
    );

    const retryButton = screen.getByRole("button", { name: "Retry" });
    await expect.element(retryButton).toBeVisible();
    await userEvent.click(retryButton);
    expect(queryState.refresh).toHaveBeenCalledTimes(1);

    queryState.error = null;
    queryState.data = {
      instanceId: codexId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [{ id: "oauth", name: "ChatGPT", description: null, type: "agent" }],
    };

    await screen.rerender(
      <ProviderWizardAuthenticationStep
        environmentId={envId}
        environmentLabel="Local"
        instanceId={codexId}
        onFinish={() => {}}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
  });
});

describe("ProviderAuthenticationSection account-switch error isolation", () => {
  it("discards a late async rejection from account A after switching to account B", async () => {
    let rejectPending!: (reason: Error) => void;
    commandState.startHandler = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectPending = reject;
        }),
    );
    queryState.error = null;
    queryState.data = {
      instanceId: codexId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [{ id: "oauth", name: "ChatGPT", description: null, type: "agent" }],
    };

    const accountA = makeProvider({
      status: "ready",
      auth: { status: "authenticated", email: "alice@example.com", label: "ChatGPT" },
    });
    const accountB = makeProvider({
      status: "ready",
      auth: { status: "authenticated", email: "bob@example.com", label: "ChatGPT" },
    });

    await using screen = await render(
      <ProviderAuthenticationSection
        environmentId={envId}
        environmentLabel="Local"
        instanceId={codexId}
        provider={accountA}
        readOnly={false}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Re-authenticate / Switch account" }));
    expect(commandState.startHandler).toHaveBeenCalledTimes(1);

    await screen.rerender(
      <ProviderAuthenticationSection
        environmentId={envId}
        environmentLabel="Local"
        instanceId={codexId}
        provider={accountB}
        readOnly={false}
      />,
    );

    await act(async () => {
      rejectPending(new Error("stale account A failure"));
      await Promise.resolve();
    });

    expect(document.body.textContent).not.toContain("Provider sign-in failed. Try again.");
  });
});
