import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  run: vi.fn(),
  alert: vi.fn(),
  release: vi.fn(),
  update: vi.fn(),
  hasScope: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: state.run,
}));
vi.mock("../components/ui/Dialog", () => ({ alert: state.alert }));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: {
    get: () => ({ modelSelection: { instanceId: "fixture-instance" } }),
  },
}));
vi.mock("./queued-run-edit", () => ({
  activeComposerDraftKey: (_threadKey: string, draftKey: string) => draftKey,
  getQueuedRunEdit: () => undefined,
  isQueuedRunEditSaving: () => false,
}));
vi.mock("./session", () => ({ readEnvironmentScope: state.hasScope }));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellAtom: () => null },
  threadEnvironment: { setModelSelection: Symbol("setModelSelection") },
}));
vi.mock("./use-composer-drafts", () => ({
  releaseComposerDraftModelSelection: state.release,
  updateComposerDraftSettings: state.update,
}));

import { selectThreadModel } from "./thread-model-selection";

const ref = {
  environmentId: EnvironmentId.make("fixture-environment"),
  threadId: ThreadId.make("fixture-thread"),
};
const pick = { instanceId: ProviderInstanceId.make("fixture-instance"), model: "fixture-model" };

beforeEach(() => {
  vi.clearAllMocks();
  state.hasScope.mockReturnValue(true);
  state.run.mockResolvedValue(AsyncResult.success(undefined));
});

it("keeps the draft and does not show an error dialog when the model change is interrupted", async () => {
  state.run.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  selectThreadModel(ref, pick);
  await Promise.resolve();

  expect(state.run).toHaveBeenCalledOnce();
  expect(state.update).toHaveBeenCalledWith(expect.any(String), { modelSelection: pick });
  expect(state.alert).not.toHaveBeenCalled();
  expect(state.release).not.toHaveBeenCalled();
});

it("reports genuine failures, including a failure combined with cancellation", async () => {
  state.run.mockResolvedValue(
    AsyncResult.failure(
      Cause.combine(Cause.fail(new Error("Fixture connection lost")), Cause.interrupt()),
    ),
  );
  selectThreadModel(ref, pick);
  await Promise.resolve();

  expect(state.alert).toHaveBeenCalledOnce();
  expect(state.release).not.toHaveBeenCalled();
});

it("releases the draft only after a successful result", async () => {
  selectThreadModel(ref, pick);
  expect(state.release).not.toHaveBeenCalled();
  await Promise.resolve();

  expect(state.alert).not.toHaveBeenCalled();
  expect(state.release).toHaveBeenCalledWith(expect.any(String), pick);
});

it("does not start the command when the thread's environment cannot operate", () => {
  state.hasScope.mockReturnValue(false);
  selectThreadModel(ref, pick);

  expect(state.run).not.toHaveBeenCalled();
});
