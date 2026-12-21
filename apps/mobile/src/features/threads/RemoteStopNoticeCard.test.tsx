import { RunId, ThreadId, type OrchestrationV2RemoteStopStatus } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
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

import { RemoteStopNoticeCard } from "./RemoteStopNoticeCard";

const threadId = ThreadId.make("thread:mobile-1");
const holderId = ThreadId.make("thread:holder-2");
const runId = RunId.make("run:remote-1");

describe("RemoteStopNoticeCard", () => {
  it("renders only for remote_state_unknown, shows lock holder and retries, and clears on confirmation", () => {
    const onRetry = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const renderCard = (
      status: OrchestrationV2RemoteStopStatus | null,
      options?: { canRetry?: boolean; retrying?: boolean },
    ) => {
      act(() =>
        root.render(
          <RemoteStopNoticeCard
            threadId={threadId}
            status={status}
            writerLockHolderTitle="Release job"
            canRetry={options?.canRetry ?? true}
            retrying={options?.retrying ?? false}
            onRetry={onRetry}
          />,
        ),
      );
    };

    renderCard({ state: "stop_accepted", runId, updatedAt: "2026-07-28T10:00:00.000Z" });
    expect(container.textContent).toBe("");

    const unknown: OrchestrationV2RemoteStopStatus = {
      state: "remote_state_unknown",
      needsAttention: true,
      runId,
      writerLockHolderThreadId: holderId,
      detail: "Remote host did not respond.",
      updatedAt: "2026-07-28T10:00:00.000Z",
    };
    renderCard(unknown);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain("Remote job not confirmed stopped");
    expect(container.textContent).toContain("Writer lock held by Release job.");
    expect(container.textContent).toContain("Remote host did not respond.");

    const retryButton = container.querySelector("button")!;
    expect(retryButton.textContent).toBe("Retry stop");
    expect(retryButton.disabled).toBe(false);
    act(() => retryButton.click());
    expect(onRetry).toHaveBeenCalledTimes(1);

    renderCard(unknown, { retrying: true });
    const busyButton = container.querySelector("button")!;
    expect(busyButton.textContent).toBe("Retrying stop...");
    expect(busyButton.disabled).toBe(true);

    renderCard(unknown, { canRetry: false });
    expect(container.querySelector("button")).toBeNull();

    renderCard({
      state: "remote_terminal_confirmed",
      needsAttention: false,
      runId,
      writerLockHolderThreadId: null,
      detail: null,
      updatedAt: "2026-07-28T10:01:00.000Z",
    });
    expect(container.textContent).toBe("");
  });
});
