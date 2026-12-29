import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    accessibilityLabel,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  View: ({ children, accessibilityRole }: { children: ReactNode; accessibilityRole?: string }) => (
    <div role={accessibilityRole}>{children}</div>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

import {
  ProviderAuthExpiryCard,
  resetProviderAuthExpiryDismissalsForTests,
} from "./ProviderAuthExpiryCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const envA = EnvironmentId.make("env-a");
const threadA = ThreadId.make("thread:a");
const threadB = ThreadId.make("thread:b");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.99.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-28T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

beforeEach(() => {
  resetProviderAuthExpiryDismissalsForTests();
});

describe("ProviderAuthExpiryCard", () => {
  it("renders only for expired providers, routes re-authentication, and adapts to permissions, policy, and recovery capability", () => {
    const onOpenProviders = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const renderCard = (
      provider: ServerProvider | null | undefined,
      options?: {
        readonly threadId?: ThreadId;
        readonly canManageProviders?: boolean;
        readonly managedPolicy?: Parameters<typeof ProviderAuthExpiryCard>[0]["managedPolicy"];
      },
    ) => {
      act(() =>
        root.render(
          <ProviderAuthExpiryCard
            environmentId={envA}
            threadId={options?.threadId ?? threadA}
            provider={provider}
            managedPolicy={options?.managedPolicy}
            canManageProviders={options?.canManageProviders ?? true}
            onOpenProviders={onOpenProviders}
          />,
        ),
      );
    };

    renderCard(makeProvider());
    expect(container.textContent).toBe("");

    const expiredCodex = makeProvider({
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex authentication expired or was revoked.",
      setup: { canAuthenticate: true, canInstall: false },
    });
    renderCard(expiredCodex);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain("Codex authentication expired");
    expect(container.textContent).toContain("Codex authentication expired or was revoked.");
    const reauthButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Re-authenticate",
    )!;
    expect(reauthButton).toBeDefined();
    act(() => reauthButton.click());
    expect(onOpenProviders).toHaveBeenCalledTimes(1);

    const expiredClaude = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      status: "error",
      auth: { status: "unauthenticated" },
      message: "OAuth token expired",
      setup: { canAuthenticate: false, canInstall: false },
    });
    renderCard(expiredClaude);
    expect(container.textContent).toContain("Claude authentication expired");
    expect(
      [...container.querySelectorAll("button")].some(
        (button) => button.textContent === "Open provider settings",
      ),
    ).toBe(true);

    // acpRegistry with canAuthenticate: false and no docs URL has no actionable recovery CTA.
    const expiredAcpNoAuth = makeProvider({
      instanceId: ProviderInstanceId.make("acp-local"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Custom ACP",
      status: "error",
      auth: { status: "unauthenticated" },
      message: "OAuth token expired",
      setup: { canAuthenticate: false, canInstall: false },
    });
    renderCard(expiredAcpNoAuth);
    expect(container.textContent).toContain("Custom ACP authentication expired");
    expect(
      [...container.querySelectorAll("button")].filter(
        (button) => button.getAttribute("aria-label") !== "Dismiss",
      ),
    ).toHaveLength(0);

    renderCard(expiredClaude, {
      managedPolicy: {
        organization: "Acme",
        limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
        lockedSettings: [],
      },
    });
    expect(
      [...container.querySelectorAll("button")].filter(
        (button) => button.getAttribute("aria-label") !== "Dismiss",
      ),
    ).toHaveLength(0);

    renderCard(expiredCodex, { canManageProviders: false });
    expect(container.textContent).toContain("Codex authentication expired");
    expect(
      [...container.querySelectorAll("button")].filter(
        (button) => button.getAttribute("aria-label") !== "Dismiss",
      ),
    ).toHaveLength(0);
    // Read-only users can still dismiss the banner.
    expect(container.querySelector('button[aria-label="Dismiss"]')).not.toBeNull();
  });

  it("scopes dismissal per thread and failure signature, and re-prompts after recovery or a new failure", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const renderCard = (provider: ServerProvider, threadId = threadA) => {
      act(() =>
        root.render(
          <ProviderAuthExpiryCard
            environmentId={envA}
            threadId={threadId}
            provider={provider}
            canManageProviders={false}
            onOpenProviders={() => {}}
          />,
        ),
      );
    };

    const expiredA = makeProvider({
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Refresh token was revoked.",
    });
    renderCard(expiredA, threadA);
    const dismissButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss"]',
    )!;
    expect(dismissButton).not.toBeNull();

    act(() => dismissButton.click());
    expect(container.textContent).toBe("");

    // Another thread still sees the alert.
    renderCard(expiredA, threadB);
    expect(container.textContent).toContain("Codex authentication expired");

    // Back on threadA: a new failure signature re-prompts immediately.
    const expiredB = makeProvider({
      status: "error",
      auth: { status: "unauthenticated" },
      message: "HTTP 401 Unauthorized",
    });
    renderCard(expiredB, threadA);
    expect(container.textContent).toContain("HTTP 401 Unauthorized");

    // Dismiss expiredB, recover to healthy, then expire again with the same message -> must re-prompt.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.click();
    });
    expect(container.textContent).toBe("");

    renderCard(makeProvider(), threadA);
    expect(container.textContent).toBe("");

    renderCard(expiredB, threadA);
    expect(container.textContent).toContain("HTTP 401 Unauthorized");
  });
});
