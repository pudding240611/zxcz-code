import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ClientSettings,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type ScopedThreadRef,
  type VcsListRefsResult,
  type VcsStatusResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "~/test-fixtures";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

const UMBRELLA_CWD = "/srv/.zxcz-remote/umbrella-ui";
const FE_CWD = `${UMBRELLA_CWD}/frontend`;
const BE_CWD = `${UMBRELLA_CWD}/backend`;
const COMMIT_FE = "2222222222222222222222222222222222222222";
const COMMIT_BE = "3333333333333333333333333333333333333333";

const state = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  statusByCwd: new Map<string, ResultAtom<VcsStatusResult>>(),
  commitsByCwd: new Map<string, ResultAtom<ReviewBranchCommitsResult>>(),
  previewCalls: [] as Array<{
    readonly cwd: string;
    readonly sourceKind?: string;
    readonly commitSha?: string;
    readonly baseRef?: string;
  }>,
  listRefsCalls: [] as Array<{
    readonly cwd: string;
    readonly refKind?: string;
  }>,
  previewAtom: null as unknown as ResultAtom<ReviewDiffPreviewResult>,
  patch: null as unknown as ResultAtom<ReviewDiffPreviewSource>,
  config: null as unknown as Atom.Atom<null>,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => state.config },
}));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({
      input,
    }: {
      input: { cwd: string; sourceKind?: string; commitSha?: string; baseRef?: string };
    }) => {
      state.previewCalls.push({
        cwd: input.cwd,
        ...(input.sourceKind !== undefined ? { sourceKind: input.sourceKind } : {}),
        ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
        ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
      });
      return state.previewAtom;
    },
    branchCommits: ({ input }: { input: { cwd: string } }) =>
      state.commitsByCwd.get(input.cwd) ??
      Atom.make(
        AsyncResult.success<ReviewBranchCommitsResult, Error>({ commits: [], truncated: false }),
      ),
    diffFilePatch: () => state.patch,
    diffFileContents: {},
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: ({ input }: { input: { cwd: string } }) => state.statusByCwd.get(input.cwd)!,
    listRefs: ({ input }: { input: { cwd: string; refKind: "local" | "remote" } }) => {
      state.listRefsCalls.push({ cwd: input.cwd, refKind: input.refKind });
      return input.refKind === "local" ? state.localRefs : state.remoteRefs;
    },
  },
}));
vi.mock("~/state/entities", () => ({
  useQuietThreadShell: () => state.thread,
  useProject: () => ({ workspaceRoot: UMBRELLA_CWD, repositoryIdentity: null }),
  useThreadCheckpointSummaries: () => [],
  useQuietThreadVisibleTurnItems: () => [],
  useQuietThreadProjection: () => null,
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  filesystemEnvironment: {},
}));
vi.mock("~/hooks/useThreadRouteTarget", () => ({ useThreadRouteRef: () => state.threadRef }));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false }),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));
vi.mock("~/state/queries", () => ({
  useCheckpointDiff: () => ({ data: null, error: null, isPending: false }),
  useTurnItemDetail: () => ({ data: null, error: null, isPending: false }),
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => async () => {} }));
vi.mock("~/editorPreferences", () => ({ useOpenInPreferredEditor: () => async () => {} }));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenuHandler: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("./diffs/DiffCommentAnnotation", () => ({ DiffCommentAnnotation: () => null }));
vi.mock("./diffs/DiffFileTree", () => ({ DiffFileTree: () => null }));
vi.mock("./DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel from "./DiffPanel";
import { useDiffPanelStore } from "~/diffPanelStore";

function setupUmbrellaHarness(
  subRepoHistorySupported: boolean,
  remoteRefsSupported: boolean = subRepoHistorySupported,
) {
  const thread = makeThreadFixture({
    id: ThreadId.make(
      subRepoHistorySupported
        ? remoteRefsSupported
          ? "thread-subrepo-full-history"
          : "thread-subrepo-legacy-refs"
        : "thread-subrepo-legacy",
    ),
    projectId: ProjectId.make("umbrella-ui"),
    worktreePath: null,
  });
  const threadRef: ScopedThreadRef = {
    environmentId: EnvironmentId.make(thread.environmentId),
    threadId: thread.id,
  };
  state.thread = thread;
  state.threadRef = threadRef;
  state.previewCalls = [];
  state.listRefsCalls = [];
  state.config = Atom.make(null);
  state.localRefs = Atom.make(
    AsyncResult.success<VcsListRefsResult, Error>({
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 2,
      refs: [
        { name: "main", isDefault: true, current: false, worktreePath: null },
        { name: "release/1.0", isDefault: false, current: false, worktreePath: null },
      ],
    }),
  );
  state.remoteRefs = Atom.make(
    AsyncResult.success<VcsListRefsResult, Error>({
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 1,
      refs: [
        {
          name: "origin/develop",
          isRemote: true,
          remoteName: "origin",
          isDefault: false,
          current: false,
          worktreePath: null,
        },
      ],
    }),
  );
  state.statusByCwd = new Map<string, ResultAtom<VcsStatusResult>>([
    [
      UMBRELLA_CWD,
      Atom.make(
        AsyncResult.success<VcsStatusResult, Error>({
          isRepo: false,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: null,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          subRepos: [
            { path: "frontend", branch: "feat/fe", clean: false, dirtyCount: 1 },
            { path: "backend", branch: "feat/be", clean: true, dirtyCount: 0 },
          ],
          subReposTruncated: false,
          ...(subRepoHistorySupported ? { subRepoHistorySupported: true } : {}),
          remoteRefsSupported,
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        }),
      ),
    ],
    [
      FE_CWD,
      Atom.make(
        AsyncResult.success<VcsStatusResult, Error>({
          isRepo: true,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: "feat/fe",
          hasWorkingTreeChanges: true,
          workingTree: { rootPath: FE_CWD, files: [], insertions: 1, deletions: 0 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        }),
      ),
    ],
    [
      BE_CWD,
      Atom.make(
        AsyncResult.success<VcsStatusResult, Error>({
          isRepo: true,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: "feat/be",
          hasWorkingTreeChanges: false,
          workingTree: { rootPath: BE_CWD, files: [], insertions: 0, deletions: 0 },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        }),
      ),
    ],
  ]);
  state.commitsByCwd = new Map<string, ResultAtom<ReviewBranchCommitsResult>>([
    [
      FE_CWD,
      Atom.make(
        AsyncResult.success<ReviewBranchCommitsResult, Error>({
          commits: [
            {
              sha: COMMIT_FE,
              subject: "feat(fe): sub-repo commit",
              committedAt: "2026-12-26T00:00:00Z",
            },
          ],
          truncated: false,
        }),
      ),
    ],
    [
      BE_CWD,
      Atom.make(
        AsyncResult.success<ReviewBranchCommitsResult, Error>({
          commits: [
            {
              sha: COMMIT_BE,
              subject: "feat(be): backend commit",
              committedAt: "2026-12-26T00:00:00Z",
            },
          ],
          truncated: false,
        }),
      ),
    ],
  ]);
  state.previewAtom = Atom.make(
    AsyncResult.success<ReviewDiffPreviewResult, Error>({
      cwd: FE_CWD,
      generatedAt: DateTime.makeUnsafe("2026-12-26T00:00:00Z"),
      sources: [
        {
          id: "branch-range",
          kind: "branch-range",
          title: "Changes",
          baseRef: "main",
          headRef: "feat/fe",
          diff: "",
          diffHash: "empty",
          truncated: false,
          files: [],
        },
        {
          id: "working-tree",
          kind: "working-tree",
          title: "Uncommitted",
          baseRef: "HEAD",
          headRef: null,
          diff: "",
          diffHash: "empty-wt",
          truncated: false,
          files: [],
        },
      ],
    }),
  );
  state.patch = Atom.make(AsyncResult.initial<ReviewDiffPreviewSource, Error>(false));
  useDiffPanelStore.getState().removeThread(threadRef);
  const registry = AtomRegistry.make();
  return {
    registry,
    threadRef,
    [Symbol.dispose]() {
      useDiffPanelStore.getState().removeThread(threadRef);
      registry.dispose();
    },
  };
}

it("enables branch & commit scopes on remote sub-repos when subRepoHistorySupported is true and clears commit on sub-repo switch", async () => {
  using ctx = setupUmbrellaHarness(true);
  await using _screen = await render(
    <RegistryContext.Provider value={ctx.registry}>
      <DiffPanel composerDraftTarget={ctx.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );

  const scopeTrigger = page.getByRole("button", { name: /^Diff scope:/ });
  await expect.element(scopeTrigger).toBeVisible();
  await userEvent.click(scopeTrigger);

  const changesItem = page.getByRole("menuitemradio", { name: "Changes" });
  await expect.element(changesItem).toBeVisible();
  await expect.element(changesItem).not.toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(changesItem).not.toBeInTheDocument();

  await act(() => useDiffPanelStore.getState().selectCommit(ctx.threadRef, COMMIT_FE));
  expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ctx.threadRef)]).toMatchObject({
    kind: "commit",
    sha: COMMIT_FE,
  });
  expect(state.previewCalls.some((c) => c.cwd === FE_CWD && c.commitSha === COMMIT_FE)).toBe(true);

  // Switching to backend sub-repo resets stale frontend commit SHA.
  const repoTrigger = page.getByRole("button", { name: /^Repository: frontend$/ });
  await expect.element(repoTrigger).toBeVisible();
  await userEvent.click(repoTrigger);
  const backendItem = page.getByRole("menuitemradio", { name: /^backend\b/ });
  await expect.element(backendItem).toBeVisible();
  await userEvent.click(backendItem);
  await expect.element(page.getByRole("button", { name: /^Repository: backend$/ })).toBeVisible();
  expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ctx.threadRef)]).toMatchObject({
    kind: "branch",
    baseRef: null,
  });
  expect(state.previewCalls.some((c) => c.cwd === BE_CWD && c.commitSha === undefined)).toBe(true);
});

it("keeps branch scope disabled and routes remote sub-repo to Uncommitted on legacy runners without subRepoHistorySupported", async () => {
  using ctx = setupUmbrellaHarness(false);
  await using _screen = await render(
    <RegistryContext.Provider value={ctx.registry}>
      <DiffPanel composerDraftTarget={ctx.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );

  const scopeTrigger = page.getByRole("button", { name: /Diff scope: Uncommitted/i });
  await expect.element(scopeTrigger).toBeVisible();
  await userEvent.click(scopeTrigger);

  const changesItem = page.getByRole("menuitemradio", { name: "Changes" });
  await expect.element(changesItem).toBeVisible();
  await expect.element(changesItem).toHaveAttribute("aria-disabled", "true");
});

it("allows picking a non-default base branch on remote sub-repos when remoteRefsSupported is true", async () => {
  using ctx = setupUmbrellaHarness(true, true);
  await using _screen = await render(
    <RegistryContext.Provider value={ctx.registry}>
      <DiffPanel composerDraftTarget={ctx.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );

  expect(state.listRefsCalls).toEqual(
    expect.arrayContaining([
      { cwd: FE_CWD, refKind: "local" },
      { cwd: FE_CWD, refKind: "remote" },
    ]),
  );

  const baseTrigger = page.getByRole("combobox", { name: /Change comparison target/i });
  await expect.element(baseTrigger).toBeVisible();
  await expect.element(baseTrigger).toBeEnabled();
  await userEvent.click(baseTrigger);

  const releaseOption = page.getByRole("option", { name: "release/1.0" });
  await expect.element(releaseOption).toBeVisible();
  await userEvent.click(releaseOption);

  expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ctx.threadRef)]).toMatchObject({
    kind: "branch",
    baseRef: "release/1.0",
  });
  expect(state.previewCalls.some((c) => c.cwd === FE_CWD && c.baseRef === "release/1.0")).toBe(
    true,
  );
});

it("disables base-branch picker and skips vcs.listRefs when remoteRefsSupported is false", async () => {
  using ctx = setupUmbrellaHarness(true, false);
  await using _screen = await render(
    <RegistryContext.Provider value={ctx.registry}>
      <DiffPanel composerDraftTarget={ctx.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );

  expect(state.listRefsCalls).toHaveLength(0);
  const disabledTrigger = page.getByRole("button", {
    name: /Base branch selection requires a newer remote runner/i,
  });
  await expect.element(disabledTrigger).toBeVisible();
  await expect.element(disabledTrigger).toBeDisabled();
});

it("waits for git status capabilities before firing vcs.listRefs while status is pending", async () => {
  using ctx = setupUmbrellaHarness(true, false);
  state.statusByCwd.set(UMBRELLA_CWD, Atom.make(AsyncResult.initial<VcsStatusResult, Error>(true)));
  await using _screen = await render(
    <RegistryContext.Provider value={ctx.registry}>
      <DiffPanel composerDraftTarget={ctx.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );

  expect(state.listRefsCalls).toHaveLength(0);
});
