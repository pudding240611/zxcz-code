import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import type {
  OrchestrationV2ForceStopThreadResult,
  OrchestrationV2RemoteStopStatus,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  permitted: true,
  supported: true,
  holderTitle: null as string | null,
  forceStop: (async () => ({
    _tag: "Success",
    value: { outcome: "killed", sharedWithThreadIds: [] },
  })) as (input: unknown) => Promise<{
    readonly _tag: "Success";
    readonly value: OrchestrationV2ForceStopThreadResult;
  }>,
  toasts: [] as Array<{ type?: string; title?: unknown; description?: unknown }>,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => (input: unknown) => state.forceStop(input)) as never,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.permitted) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() =>
    new Map([
      [
        EnvironmentId.make("environment:test"),
        { environment: { capabilities: { threadForceStop: state.supported } } },
      ],
    ])) as never,
}));

vi.mock(import("../../rpc/atomRegistry"), () => ({
  appAtomRegistry: {
    get: () => (state.holderTitle === null ? null : { title: state.holderTitle }),
  } as never,
}));

vi.mock(import("../ui/toast"), () => ({
  toastManager: {
    add: (toast: { type?: string; title?: unknown; description?: unknown }) => {
      state.toasts.push(toast);
      return "toast-id";
    },
  } as never,
}));

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { remoteStopBannerItem } from "./ThreadActivityBanners";
import { useForceStopThread } from "./useForceStopThread";

const environmentId = EnvironmentId.make("environment:test");
const threadId = ThreadId.make("thread:remote");
const holderThreadId = ThreadId.make("thread:holder");
const runId = RunId.make("run:remote-stop");

function setup() {
  state.permitted = true;
  state.supported = true;
  state.holderTitle = null;
  state.toasts = [];
  state.forceStop = async () => ({
    _tag: "Success",
    value: { outcome: "killed", sharedWithThreadIds: [] },
  });
}

function ForceStopHarness(props: { readonly status: OrchestrationV2RemoteStopStatus | null }) {
  const { canForceStop, stoppingThreadId, forceStopThread } = useForceStopThread(environmentId);
  const banner = remoteStopBannerItem({
    threadId,
    status: props.status,
    writerLockHolderTitle: state.holderTitle,
    canRetry: canForceStop,
    retrying: stoppingThreadId === threadId,
    onRetry: () => void forceStopThread(threadId, props.status?.runId ?? undefined),
  });
  return (
    <>
      <button type="button" onClick={() => void forceStopThread(threadId, runId)}>
        Trigger force stop
      </button>
      <ComposerBannerStack items={banner === null ? [] : [banner]} />
    </>
  );
}

it("reports remote_state_unknown as an unconfirmed warning distinct from releasing", async () => {
  setup();
  state.holderTitle = "Build runner";
  state.forceStop = async () => ({
    _tag: "Success",
    value: {
      outcome: "remote_state_unknown",
      sharedWithThreadIds: [],
      remoteStop: {
        state: "remote_state_unknown",
        needsAttention: true,
        runId,
        writerLockHolderThreadId: holderThreadId,
        detail: "Runner stop request timed out.",
        updatedAt: "2026-07-28T10:00:00.000Z",
      },
    },
  });

  await using screen = await render(<ForceStopHarness status={null} />);
  await screen.getByRole("button", { name: "Trigger force stop" }).click();
  await vi.waitFor(() => expect(state.toasts).toHaveLength(1));
  expect(state.toasts[0]).toEqual({
    type: "warning",
    title: "Remote job not confirmed stopped",
    description:
      "The remote job may still be running. Writer lock held by Build runner. Runner stop request timed out.",
  });

  state.forceStop = async () => ({
    _tag: "Success",
    value: { outcome: "releasing", sharedWithThreadIds: [] },
  });
  await screen.getByRole("button", { name: "Trigger force stop" }).click();
  await vi.waitFor(() => expect(state.toasts).toHaveLength(2));
  expect(state.toasts[1]).toEqual({
    type: "info",
    title: "Turn stopped; the agent is still shutting down",
  });
});

it("renders the unconfirmed remote stop banner with lock holder, retries stop, and clears on confirmation", async () => {
  setup();
  state.holderTitle = "Deploy worker";
  const retryResult = Promise.withResolvers<{
    readonly _tag: "Success";
    readonly value: OrchestrationV2ForceStopThreadResult;
  }>();
  const forceStopSpy = vi.fn(() => retryResult.promise);
  state.forceStop = forceStopSpy;

  const unknownStatus: OrchestrationV2RemoteStopStatus = {
    state: "remote_state_unknown",
    needsAttention: true,
    runId,
    writerLockHolderThreadId: holderThreadId,
    detail: "Stop confirmation timed out.",
    updatedAt: "2026-07-28T10:00:00.000Z",
  };

  await using screen = await render(
    <ForceStopHarness
      status={{ state: "stop_accepted", runId, updatedAt: "2026-07-28T09:59:00.000Z" }}
    />,
  );
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();

  await screen.rerender(<ForceStopHarness status={unknownStatus} />);
  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toContain("Remote job not confirmed stopped");
  expect(alert.element().textContent).toContain("Writer lock held by Deploy worker.");
  expect(alert.element().textContent).toContain("Stop confirmation timed out.");

  await page.getByRole("button", { name: "Retry stop" }).click();
  expect(forceStopSpy).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, runId },
  });
  await expect.element(page.getByRole("button", { name: "Retrying stop..." })).toBeDisabled();

  retryResult.resolve({
    _tag: "Success",
    value: {
      outcome: "released",
      sharedWithThreadIds: [],
      remoteStop: {
        state: "remote_terminal_confirmed",
        needsAttention: false,
        runId,
        writerLockHolderThreadId: null,
        detail: null,
        updatedAt: "2026-07-28T10:01:00.000Z",
      },
    },
  });
  await expect.element(page.getByRole("button", { name: "Retry stop" })).toBeEnabled();

  await screen.rerender(
    <ForceStopHarness
      status={{
        state: "remote_terminal_confirmed",
        needsAttention: false,
        runId,
        writerLockHolderThreadId: null,
        detail: null,
        updatedAt: "2026-07-28T10:01:00.000Z",
      }}
    />,
  );
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("hides Retry stop when force stop permission is absent", async () => {
  setup();
  state.permitted = false;

  await using screen = await render(
    <ForceStopHarness
      status={{
        state: "remote_state_unknown",
        needsAttention: true,
        runId,
        updatedAt: "2026-07-28T10:00:00.000Z",
      }}
    />,
  );
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Retry stop" })).not.toBeInTheDocument();
});
