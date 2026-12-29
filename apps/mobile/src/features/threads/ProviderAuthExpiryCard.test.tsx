import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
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

import { ProviderAuthExpiryCard } from "./ProviderAuthExpiryCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe("ProviderAuthExpiryCard", () => {
  it("renders only for expired providers, routes re-authentication, and adapts to permissions, policy, and CLI-only providers", () => {
    const onOpenProviders = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const renderCard = (
      provider: ServerProvider | null | undefined,
      canManageProviders = true,
      managedPolicy?: Parameters<typeof ProviderAuthExpiryCard>[0]["managedPolicy"],
    ) => {
      act(() =>
        root.render(
          <ProviderAuthExpiryCard
            provider={provider}
            managedPolicy={managedPolicy}
            canManageProviders={canManageProviders}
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
    const reauthButton = container.querySelector("button")!;
    expect(reauthButton.textContent).toBe("Re-authenticate");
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
    expect(container.querySelector("button")?.textContent).toBe("Open provider settings");

    const expiredNoInAppOther = makeProvider({
      instanceId: ProviderInstanceId.make("pi"),
      driver: ProviderDriverKind.make("pi"),
      displayName: "Pi",
      status: "error",
      auth: { status: "unauthenticated" },
      message: "OAuth token expired",
      setup: { canAuthenticate: false, canInstall: false },
    });
    renderCard(expiredNoInAppOther);
    expect(container.textContent).toContain("Pi authentication expired");
    expect(container.querySelector("button")).toBeNull();

    renderCard(expiredClaude, true, {
      organization: "Acme",
      limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
      lockedSettings: [],
    });
    expect(container.querySelector("button")).toBeNull();

    renderCard(expiredCodex, false);
    expect(container.textContent).toContain("Codex authentication expired");
    expect(container.querySelector("button")).toBeNull();
  });
});
