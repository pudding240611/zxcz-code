import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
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
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  View: ({ children, accessibilityRole }: { children?: ReactNode; accessibilityRole?: string }) => (
    <div role={accessibilityRole}>{children}</div>
  ),
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Platform: { OS: "android" },
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/GlassSurface", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { resolveComposerAuthExpiryRecoveryKind } from "../settings/providerAuthExpiry";
import { ComposerErrorNotice } from "./ComposerErrorNotice";
import { ProviderAuthExpiryCard } from "./ProviderAuthExpiryCard";
import { resolveThreadEffectiveProvider } from "./thread-provider-instance";
import {
  resetProviderAuthExpiryDismissalsForTests,
  subscribeProviderAuthExpiryDismissalSync,
} from "./providerAuthExpiryDismissals";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const threadA = ThreadId.make("thread:a");
const threadB = ThreadId.make("thread:b");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: codexId,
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
      instanceId: claudeId,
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

  it("clears dismissals across all threads on shared provider recovery even while a thread is unmounted, without mutating during render", () => {
    const registry = AtomRegistry.make();
    const providersAtom = Atom.make<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>>(
      new Map(),
    );
    const stopSync = subscribeProviderAuthExpiryDismissalSync({
      registry,
      providersByEnvironmentAtom: providersAtom,
    });
    using _sync = { [Symbol.dispose]: () => stopSync() };

    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const renderCard = (
      provider: ServerProvider,
      options: { readonly environmentId?: EnvironmentId; readonly threadId?: ThreadId } = {},
    ) => {
      act(() =>
        root.render(
          <ProviderAuthExpiryCard
            environmentId={options.environmentId ?? envA}
            threadId={options.threadId ?? threadA}
            provider={provider}
            canManageProviders={false}
            onOpenProviders={() => {}}
          />,
        ),
      );
    };

    const expiredCodex = makeProvider({
      status: "error",
      auth: { status: "unauthenticated" },
      message: "HTTP 401 Unauthorized",
    });
    const expiredClaude = makeProvider({
      instanceId: claudeId,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      status: "error",
      auth: { status: "unauthenticated" },
      message: "HTTP 401 Unauthorized",
    });

    // Dismiss Codex expiry in threadA (envA), Claude in threadA (envA), and Codex in threadA (envB).
    renderCard(expiredCodex, { environmentId: envA, threadId: threadA });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.click();
    });
    expect(container.textContent).toBe("");

    renderCard(expiredClaude, { environmentId: envA, threadId: threadA });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.click();
    });
    expect(container.textContent).toBe("");

    renderCard(expiredCodex, { environmentId: envB, threadId: threadA });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.click();
    });
    expect(container.textContent).toBe("");

    // threadB on envA still sees the alert (dismissal is scoped per thread), then dismisses it too.
    renderCard(expiredCodex, { environmentId: envA, threadId: threadB });
    expect(container.textContent).toContain("HTTP 401 Unauthorized");
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.click();
    });
    expect(container.textContent).toBe("");

    // Rendering a healthy snapshot directly must NOT mutate dismissals during render.
    renderCard(makeProvider(), { environmentId: envA, threadId: threadA });
    renderCard(expiredCodex, { environmentId: envA, threadId: threadA });
    expect(container.textContent).toBe("");

    // A ready snapshot with auth.status === "unknown" must NOT clear dismissals on either thread.
    act(() => {
      registry.set(
        providersAtom,
        new Map([[envA, [makeProvider({ status: "ready", auth: { status: "unknown" } })]]]),
      );
    });
    act(() => {
      registry.set(providersAtom, new Map([[envA, [expiredCodex]]]));
    });
    renderCard(expiredCodex, { environmentId: envA, threadId: threadA });
    expect(container.textContent).toBe("");
    renderCard(expiredCodex, { environmentId: envA, threadId: threadB });
    expect(container.textContent).toBe("");

    // A ready+authenticated snapshot carrying explicit token-expiry usage evidence must NOT clear dismissals.
    act(() => {
      registry.set(
        providersAtom,
        new Map([
          [
            envA,
            [
              makeProvider({
                status: "ready",
                auth: { status: "authenticated" },
                usageLimits: {
                  checkedAt: "2026-12-28T00:05:00.000Z",
                  windows: [],
                  unavailable: { reason: "probeFailed", message: "OAuth token expired (401)" },
                },
              }),
            ],
          ],
        ]),
      );
    });
    act(() => {
      registry.set(providersAtom, new Map([[envA, [expiredCodex]]]));
    });
    renderCard(expiredCodex, { environmentId: envA, threadId: threadA });
    expect(container.textContent).toBe("");
    renderCard(expiredCodex, { environmentId: envA, threadId: threadB });
    expect(container.textContent).toBe("");

    // Switch away while (envA, codex) explicitly recovers to auth.status === "authenticated"
    // and then expires again with the EXACT same failure signature.
    renderCard(expiredClaude, { environmentId: envA, threadId: threadB });
    act(() => {
      registry.set(providersAtom, new Map([[envA, [makeProvider()]]]));
    });
    act(() => {
      registry.set(providersAtom, new Map([[envA, [expiredCodex]]]));
    });

    // Returning to BOTH threadA and threadB must re-prompt for (envA, codex).
    renderCard(expiredCodex, { environmentId: envA, threadId: threadA });
    expect(container.textContent).toContain("HTTP 401 Unauthorized");
    renderCard(expiredCodex, { environmentId: envA, threadId: threadB });
    expect(container.textContent).toContain("HTTP 401 Unauthorized");

    // Unrelated (envA, claudeAgent) and (envB, codex) dismissals remain intact.
    renderCard(expiredClaude, { environmentId: envA, threadId: threadA });
    expect(container.textContent).toBe("");
    renderCard(expiredCodex, { environmentId: envB, threadId: threadA });
    expect(container.textContent).toBe("");
  });

  it("offers direct re-authentication from ComposerErrorNotice for the handed-off runtime provider before snapshots update", () => {
    const codexWorkId = ProviderInstanceId.make("codex_work");
    const providers = [
      makeProvider({
        instanceId: claudeId,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
      }),
      makeProvider({
        instanceId: codexWorkId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        setup: { canAuthenticate: true, canInstall: false },
      }),
    ];
    const effectiveProvider = resolveThreadEffectiveProvider(providers, {
      modelSelection: { instanceId: claudeId, model: "claude-sonnet-4-6" },
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: codexWorkId,
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-12-28T00:01:00.000Z",
      },
    });
    expect(effectiveProvider?.instanceId).toBe(codexWorkId);

    const recoveryKind = resolveComposerAuthExpiryRecoveryKind({
      composerError: "Codex authentication expired or was revoked.",
      provider: effectiveProvider,
      canManageProviders: true,
    });
    expect(recoveryKind).toBe("reauthenticate");

    const openedTargets: ProviderInstanceId[] = [];
    const onDismiss = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    act(() =>
      root.render(
        <ComposerErrorNotice
          message="Codex authentication expired or was revoked."
          action={{
            label: "Re-authenticate",
            onPress: () => {
              if (effectiveProvider) openedTargets.push(effectiveProvider.instanceId);
            },
          }}
          onDismiss={onDismiss}
        />,
      ),
    );
    expect(container.textContent).toContain("Codex authentication expired or was revoked.");
    const reauthButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Re-authenticate",
    );
    expect(reauthButton).toBeDefined();
    act(() => reauthButton!.click());
    expect(openedTargets).toEqual([codexWorkId]);
  });
});
