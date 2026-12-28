import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  CheckpointRef,
  CheckpointScopeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type ClientSettings,
  type OrchestrationGetTurnDiffResult,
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

const state = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  previews: new Map<string | null, ResultAtom<ReviewDiffPreviewResult>>(),
  patch: null as unknown as ResultAtom<ReviewDiffPreviewSource>,
  diffFilesCollapsed: false,
  project: {
    workspaceRoot: "/project",
    repositoryIdentity: null as { rootPath: string } | null,
  },
  toolCallItem: null as unknown,
  config: null as unknown as Atom.Atom<null>,
  status: null as unknown as ResultAtom<VcsStatusResult>,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  commits: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
  checkpoints: [] as unknown[],
  checkpointDiff: null as Partial<OrchestrationGetTurnDiffResult> | null,
  atomCommandOptions: [] as Array<{ readonly command: unknown; readonly options?: unknown }>,
  atomCommandCalls: [] as Array<{ readonly command: unknown; readonly payload: unknown }>,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => state.config },
}));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({ input }: { input: { cwd?: string; baseRef?: string } }) =>
      (input.cwd ? state.previews.get(input.cwd) : undefined) ??
      state.previews.get(input.baseRef ?? null)!,
    branchCommits: () => state.commits,
    diffFilePatch: () => state.patch,
    diffFileContents: {},
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: () => state.status,
    refreshStatus: {},
    listRefs: ({ input }: { input: { refKind: "local" | "remote" } }) =>
      input.refKind === "local" ? state.localRefs : state.remoteRefs,
  },
}));
vi.mock("~/state/entities", () => ({
  useQuietThreadShell: () => state.thread,
  useProject: () => state.project,
  useThreadCheckpointSummaries: () => state.checkpoints,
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
    select({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: state.diffFilesCollapsed }),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));
vi.mock("~/state/queries", () => ({
  useCheckpointDiff: () => ({ data: state.checkpointDiff, error: null, isPending: false }),
  useTurnItemDetail: () => ({
    data: state.toolCallItem ? { item: state.toolCallItem } : null,
    error: null,
    isPending: false,
  }),
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown, options?: unknown) => {
    state.atomCommandOptions.push({ command, options });
    return async (payload: unknown) => {
      state.atomCommandCalls.push({ command, payload });
    };
  },
}));
vi.mock("~/editorPreferences", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/editorPreferences")>();
  return {
    ...actual,
    useOpenInPreferredEditor:
      (
        environmentId: EnvironmentId | null,
        _availableEditors: readonly string[],
        projectRoot?: string,
        threadRef?: ScopedThreadRef | null,
      ) =>
      async (targetPath: string) => {
        const preview = actual.resolveRemoteWorkspacePreviewTarget(targetPath, projectRoot);
        if (preview && threadRef && threadRef.environmentId === environmentId) {
          useRightPanelStore.getState().openFile(threadRef, preview.relativePath, preview.line);
          return AsyncResult.success("in-app-preview" as const);
        }
        return AsyncResult.success("vscode" as const);
      },
  };
});
vi.mock("~/fileContextMenu", () => ({ useFileContextMenuHandler: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("./diffs/DiffCommentAnnotation", () => ({ DiffCommentAnnotation: () => null }));
vi.mock("./diffs/DiffFileTree", () => ({ DiffFileTree: () => null }));
vi.mock("./DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel, { resolveDiffReviewSectionId, resolveDiffReviewSectionTitle } from "./DiffPanel";
import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

const cwd = "/project-worktree";
const errorMessage = "Could not find a common commit between 'origin/orphan' and HEAD.";

function preview(): ReviewDiffPreviewResult {
  return {
    cwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    sources: [
      {
        id: "branch",
        kind: "branch-range",
        title: "Changes",
        baseRef: "main",
        headRef: "dev",
        diff: "",
        diffHash: "empty",
        truncated: false,
        patchesDeferred: true,
        files: [],
      },
    ],
  };
}

function setup(failedBaseRef: string | null) {
  const reset = () => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({ collapsedFileKeysByScopeKey: {} });
    useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  };
  reset();
  state.diffFilesCollapsed = false;
  state.project = { workspaceRoot: "/project", repositoryIdentity: null };
  state.toolCallItem = null;
  state.checkpoints = [];
  state.checkpointDiff = null;
  state.atomCommandOptions = [];
  state.atomCommandCalls = [];
  const patch = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
    AsyncResult.initial(),
  );
  state.patch = patch;
  state.threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  state.thread = makeThreadFixture({
    ...state.threadRef,
    id: state.threadRef.threadId,
    projectId: ProjectId.make("project"),
    branch: "dev",
    worktreePath: cwd,
  });
  state.previews.clear();
  state.previews.set(null, Atom.make(AsyncResult.success(preview())));
  state.previews.set("main", Atom.make(AsyncResult.success(preview())));
  state.previews.set(failedBaseRef, Atom.make(AsyncResult.fail(new Error(errorMessage))));
  state.config = Atom.make(null);
  state.status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: false,
      workingTree: { rootPath: cwd, files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const refs = (names: string[], isRemote: boolean): VcsListRefsResult => ({
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: names.length,
    refs: names.map((name) => ({
      name,
      isRemote,
      ...(isRemote ? { remoteName: "origin" } : {}),
      current: name === "dev",
      isDefault: name === "main",
      worktreePath: null,
    })),
  });
  state.localRefs = Atom.make(AsyncResult.success(refs(["dev", "main"], false)));
  state.remoteRefs = Atom.make(AsyncResult.success(refs(["origin/orphan"], true)));
  state.commits = Atom.make(AsyncResult.success({ commits: [], truncated: false }));
  useDiffPanelStore.getState().selectBranchBaseRef(state.threadRef, failedBaseRef);
  const registry = AtomRegistry.make();
  return {
    registry,
    patch,
    threadRef: state.threadRef,
    [Symbol.dispose]() {
      registry.dispose();
      reset();
    },
  };
}

it.each([
  {
    name: "a saved unrelated branch",
    failedBaseRef: "origin/orphan",
    recovery: "Automatic",
    baseRef: null,
  },
  {
    name: "an automatic base with unrelated history",
    failedBaseRef: null,
    recovery: "main",
    baseRef: "main",
  },
])(
  "recovers from $name without leaving the diff panel",
  async ({ failedBaseRef, recovery, baseRef }) => {
    using context = setup(failedBaseRef);
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText(errorMessage, { exact: true })).toBeVisible();
    const selector = screen.getByRole("combobox", { name: /Change comparison target/ });
    await vi.waitFor(() => expect(selector.query()).not.toBeNull());
    await userEvent.click(selector);
    await expect.element(page.getByRole("option", { name: "main", exact: true })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: recovery, exact: true }));
    await expect.element(screen.getByText("No net changes in this selection.")).toBeVisible();
    await expect.element(screen.getByText(errorMessage, { exact: true })).not.toBeInTheDocument();
    const key = scopedThreadKey(context.threadRef);
    await vi.waitFor(() => {
      expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({ kind: "branch", baseRef });
      expect(useDiffPanelStore.getState().branchBaseRefByThreadKey[key]).toBe(baseRef);
    });
  },
);

it("opens a repository-relative file from a nested project without a remote", async () => {
  using context = setup("origin/orphan");
  state.thread = { ...state.thread!, worktreePath: null };
  const path = "project/back\\slash.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  state.status = Atom.make(
    AsyncResult.success({
      ...AsyncResult.getOrElse(context.registry.get(state.status), () => {
        throw new Error("Missing status");
      }),
      workingTree: { rootPath: "/", files: [], insertions: 0, deletions: 0 },
    }),
  );
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByText(path, { exact: true }));
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, context.threadRef),
  ).toMatchObject({ activeSurfaceId: "file:back\\slash.txt" });
});

it("explains a branch diff whose only changes are hidden test files", async () => {
  using context = setup("origin/orphan");
  using _hideTestFiles = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("zxcz:diff-hide-test-files");
      window.localStorage.removeItem("t3code.diffHideTestFiles");
    },
  };
  const path = "math.test.ts";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hide test files", exact: true }));
  await expect.element(screen.getByText(path, { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("1 test file hidden", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Show test files", exact: true }));
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
});

it.each([false, true])(
  "expands an unloaded file on the first click with default collapse %s",
  async (collapsed) => {
    using context = setup("origin/orphan");
    state.diffFilesCollapsed = collapsed;
    const path = `pending-${collapsed}.txt`;
    const metadata = preview();
    const source = {
      ...metadata.sources[0]!,
      files: [{ path, previousPath: null, additions: 1, deletions: 1 }],
    };
    state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
    useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
        </div>
      </RegistryContext.Provider>,
    );
    const toggle = screen.getByRole("button", { name: `Expand ${path}`, exact: true });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    await act(() =>
      context.registry.set(
        context.patch,
        AsyncResult.success({
          ...source,
          diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
        }),
      ),
    );
    const loadedToggle = screen.getByRole("button", { name: `Collapse ${path}`, exact: true });
    await expect.element(loadedToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
    await userEvent.click(loadedToggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  },
);

it("does not report a clean working tree when an empty preview is truncated", async () => {
  using context = setup("origin/orphan");
  const source: ReviewDiffPreviewSource = {
    id: "remote-working-tree",
    kind: "working-tree",
    title: "Working Tree",
    baseRef: null,
    headRef: null,
    diff: "",
    diffHash: "partial",
    truncated: true,
  };
  state.previews.set(null, Atom.make(AsyncResult.success({ ...preview(), sources: [source] })));
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByText("This preview exceeds the size limit. Changes shown are incomplete."))
    .toBeVisible();
  await expect
    .element(screen.getByText("No net changes in this selection."))
    .not.toBeInTheDocument();
});

it("says a turn diff cut off at the server's size limit is incomplete", async () => {
  using context = setup("origin/orphan");
  state.checkpoints = [
    {
      runId: "run",
      checkpointTurnCount: 1,
      checkpointRef: "ref",
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  state.checkpointDiff = {
    diff: "diff --git a/first.txt b/first.txt\n--- a/first.txt\n+++ b/first.txt\n@@ -0,0 +1 @@\n+visible\n\n[truncated]",
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"));
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("first.txt", { exact: true }).first()).toBeVisible();
  await expect
    .element(screen.getByText("This preview exceeds the size limit. Changes shown are incomplete."))
    .toBeVisible();
});

it("shows a turn's repositories in a folder that is not a Git repository", async () => {
  using context = setup("origin/orphan");
  state.status = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const patch = (path: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`;
  const repository = (name: string) => ({
    scopeId: CheckpointScopeId.make(`scope-${name}`),
    name,
    repositoryPath: `${cwd}/${name}`,
    cwd: `${cwd}/${name}`,
    relativePath: name,
    files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
    baselineMissing: false,
  });
  state.checkpoints = [
    {
      runId: RunId.make("run-1"),
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.make("refs/t3/root-1"),
      status: "missing",
      files: [],
      repositories: [repository("api"), repository("web")],
      assistantMessageId: null,
      completedAt: "2026-11-10T00:00:00.000Z",
    },
  ];
  state.checkpointDiff = {
    threadId: context.threadRef.threadId,
    fromTurnCount: 0,
    toTurnCount: 1,
    diff: "",
    repositories: ["api", "web"].map((name) => ({
      name,
      repositoryPath: `${cwd}/${name}`,
      relativePath: name,
      diff: patch("README.md"),
    })),
  };
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, width: 390, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          mode="embedded"
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  const api = screen.getByRole("button", { name: "Collapse api/README.md", exact: true });
  const web = screen.getByRole("button", { name: "Collapse web/README.md", exact: true });
  await expect.element(api).toBeVisible();
  await expect.element(web).toBeVisible();
  // Both pickers keep their labels in a phone-width panel.
  await expect.element(screen.getByText("Latest turn", { exact: true })).toBeVisible();
  const picker = screen.getByRole("button", { name: "Repository: All repositories" });
  await expect.element(picker.getByText("All repositories")).toBeVisible();
  await userEvent.click(picker);
  await userEvent.click(page.getByRole("menuitemradio", { name: "web" }));
  await expect.element(web).toBeVisible();
  await expect.element(api).not.toBeInTheDocument();
});

// Paths as git's numstat reports them; the parsed patch keeps their edge whitespace.
it.each([
  { path: " leading.ts", name: " leading.ts" },
  { path: "src/trailing.ts ", name: "src/trailing.ts " },
])("reveals the turn file $path picked from the changed files", async ({ path, name }) => {
  using context = setup("origin/orphan");
  state.diffFilesCollapsed = true;
  state.checkpoints = [
    {
      runId: "run",
      checkpointTurnCount: 1,
      checkpointRef: "ref",
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  state.checkpointDiff = {
    diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\t\n@@ -0,0 +1 @@\n+revealed\n`,
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"), path);
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("button", { name: `Collapse ${name}`, exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

it("opens a file from a tool call's diff by the path its agent recorded", async () => {
  using context = setup("origin/orphan");
  // A local thread in a project that is the repository's apps/web folder.
  state.thread = { ...state.thread!, worktreePath: null };
  state.project = { workspaceRoot: "/repo/apps/web", repositoryIdentity: { rootPath: "/repo" } };
  const status = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(
    AsyncResult.success({ ...status, workingTree: { ...status.workingTree, rootPath: "/repo" } }),
  );
  // Claude's Edit can record a path relative to the workspace, unlike the repository's diffs.
  state.toolCallItem = {
    type: "file_change",
    fileName: "src/a.ts",
    diffStr: "--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-before\n+after\n",
  };
  useDiffPanelStore.getState().selectToolCall(context.threadRef, {
    threadId: context.threadRef.threadId,
    itemId: TurnItemId.make("edit"),
    revision: "1",
  });
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div className="flex h-[600px] flex-col">
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByText("src/a.ts", { exact: true }));
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, context.threadRef),
    ).toMatchObject({ activeSurfaceId: "file:src/a.ts" }),
  );
});

it("isolates collapse state, shows sub-repo branch, routes sub-repo click to preview, and surfaces errors across remote sub-repositories", async () => {
  using context = setup("origin/orphan");
  const remoteCwd = "/srv/.zxcz-remote/umbrella-ui";
  state.thread = { ...state.thread!, worktreePath: remoteCwd };
  const frontendCwd = `${remoteCwd}/frontend`;
  const backendCwd = `${remoteCwd}/backend`;
  const brokenCwd = `${remoteCwd}/broken`;
  const baseStatus = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(
    AsyncResult.success({
      ...baseStatus,
      isRepo: false,
      refName: null,
      subRepos: [
        {
          path: "frontend",
          branch: "feat/web",
          aheadCount: 0,
          behindCount: 0,
          clean: false,
          dirtyCount: 1,
        },
        {
          path: "backend",
          branch: "main",
          aheadCount: 0,
          behindCount: 0,
          clean: false,
          dirtyCount: 1,
        },
        {
          path: "broken",
          branch: "main",
          aheadCount: 0,
          behindCount: 0,
          clean: false,
          dirtyCount: 1,
        },
      ],
    }),
  );

  const subRepoPreview = (repoCwd: string, line: string): ReviewDiffPreviewResult => ({
    cwd: repoCwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    sources: [
      {
        id: "working-tree",
        kind: "working-tree",
        title: "Uncommitted",
        baseRef: "HEAD",
        headRef: null,
        diff: `diff --git a/src/App.tsx b/src/App.tsx\n--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-old\n+${line}\n`,
        files: [
          {
            path: "src/App.tsx",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
        ],
        diffHash: `${repoCwd}-hash`,
        truncated: false,
      },
    ],
  });

  state.previews.set(
    frontendCwd,
    Atom.make(AsyncResult.success(subRepoPreview(frontendCwd, "web"))),
  );
  state.previews.set(backendCwd, Atom.make(AsyncResult.success(subRepoPreview(backendCwd, "api"))));
  state.previews.set(
    brokenCwd,
    Atom.make(AsyncResult.fail(new Error("Remote sub-repository read failed."))),
  );

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div className="flex h-[600px] flex-col">
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );

  // Starts on first remote sub-repo ("frontend"), displays its branch, and collapses src/App.tsx.
  await expect.element(screen.getByText("feat/web", { exact: true })).toBeVisible();
  const collapseBtn = screen.getByRole("button", { name: "Collapse src/App.tsx", exact: true });
  await expect.element(collapseBtn).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(collapseBtn);
  await expect
    .element(screen.getByRole("button", { name: "Expand src/App.tsx", exact: true }))
    .toHaveAttribute("aria-expanded", "false");

  // Clicking a remote sub-repo file routes to the in-app read-only preview panel without host editor calls.
  await userEvent.click(screen.getByText("src/App.tsx", { exact: true }));
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, context.threadRef)
      .activeSurfaceId,
  ).toBe("file:frontend/src/App.tsx");
  expect(state.atomCommandCalls).toEqual([]);

  // Switching to "backend" isolates collapse state (src/App.tsx starts expanded, not collapsed).
  const repoPicker = screen.getByRole("button", { name: "Repository: frontend" });
  await userEvent.click(repoPicker);
  await userEvent.click(page.getByRole("menuitemradio", { name: /backend/ }));
  await expect
    .element(screen.getByRole("button", { name: "Collapse src/App.tsx", exact: true }))
    .toHaveAttribute("aria-expanded", "true");

  // Switching to "broken" surfaces the error visibly instead of showing stale diff from backend.
  const backendPicker = screen.getByRole("button", { name: "Repository: backend" });
  await userEvent.click(backendPicker);
  await userEvent.click(page.getByRole("menuitemradio", { name: /broken/ }));
  await expect
    .element(screen.getByText("Remote sub-repository read failed.", { exact: true }))
    .toBeVisible();
});

it("scopes review comment sectionId and sectionTitle per repository with deterministic 255-char cap while preserving root", () => {
  expect(
    resolveDiffReviewSectionId({
      baseSectionId: "unstaged",
      isGitSelection: true,
      repository: null,
    }),
  ).toBe("unstaged");
  expect(
    resolveDiffReviewSectionId({
      baseSectionId: "unstaged",
      isGitSelection: true,
      repository: { repositoryPath: "", name: "", remoteSubRepo: false },
    }),
  ).toBe("unstaged");
  expect(
    resolveDiffReviewSectionId({
      baseSectionId: "turn:run-1",
      isGitSelection: false,
      repository: { repositoryPath: "/proj/frontend", name: "frontend", remoteSubRepo: true },
    }),
  ).toBe("turn:run-1");

  const feId = resolveDiffReviewSectionId({
    baseSectionId: "unstaged",
    isGitSelection: true,
    repository: { repositoryPath: "/proj/frontend", name: "frontend", remoteSubRepo: true },
  });
  const beId = resolveDiffReviewSectionId({
    baseSectionId: "unstaged",
    isGitSelection: true,
    repository: { repositoryPath: "/proj/backend", name: "backend", remoteSubRepo: true },
  });
  expect(feId).toBe("unstaged:repo:frontend");
  expect(beId).toBe("unstaged:repo:backend");
  expect(feId).not.toBe(beId);

  expect(
    resolveDiffReviewSectionTitle({
      baseTitle: "Uncommitted",
      isGitSelection: true,
      repository: null,
    }),
  ).toBe("Uncommitted");
  expect(
    resolveDiffReviewSectionTitle({
      baseTitle: "Uncommitted",
      isGitSelection: true,
      repository: { repositoryPath: "/proj/frontend", name: "frontend", remoteSubRepo: true },
    }),
  ).toBe("Uncommitted · frontend");

  const longPrefix = "a/".repeat(130);
  const longA = resolveDiffReviewSectionId({
    baseSectionId: "unstaged",
    isGitSelection: true,
    repository: {
      repositoryPath: `/proj/${longPrefix}alpha`,
      name: `${longPrefix}alpha`,
      remoteSubRepo: true,
    },
  });
  const longB = resolveDiffReviewSectionId({
    baseSectionId: "unstaged",
    isGitSelection: true,
    repository: {
      repositoryPath: `/proj/${longPrefix}beta`,
      name: `${longPrefix}beta`,
      remoteSubRepo: true,
    },
  });
  expect(longA.length).toBeLessThanOrEqual(255);
  expect(longB.length).toBeLessThanOrEqual(255);
  expect(longA).not.toBe(longB);

  // Distinct native checkouts differing only by trailing whitespace keep distinct section IDs.
  const trimmedPathId = resolveDiffReviewSectionId({
    baseSectionId: "unstaged",
    isGitSelection: true,
    repository: { repositoryPath: "/work/repo", name: "repo" },
  });
  const trailingSpacePathId = resolveDiffReviewSectionId({
    baseSectionId: "unstaged",
    isGitSelection: true,
    repository: { repositoryPath: "/work/repo ", name: "repo " },
  });
  expect(trimmedPathId).not.toBe(trailingSpacePathId);
});

it("recovers failed umbrella status and refreshes parent sub-repo branch badges on manual refresh without duplicate failure toasts", async () => {
  using context = setup("origin/orphan");
  const frontendCwd = `${cwd}/frontend`;
  const baseStatus = AsyncResult.getOrThrow(context.registry.get(state.status));
  let statusPhase: "failed" | "v1" | "v2" = "failed";

  state.status = Atom.make<AsyncResult.AsyncResult<VcsStatusResult, Error>>(() => {
    if (statusPhase === "failed") {
      return AsyncResult.fail(new Error("503 initial status failed"));
    }
    return AsyncResult.success({
      ...baseStatus,
      isRepo: false,
      refName: null,
      subRepos: [
        {
          path: "frontend",
          branch: statusPhase === "v1" ? "feat/old" : "feat/new",
          aheadCount: 0,
          behindCount: 0,
          clean: false,
          dirtyCount: 1,
        },
      ],
    });
  });

  state.previews.set(
    frontendCwd,
    Atom.make(
      AsyncResult.success<ReviewDiffPreviewResult, Error>({
        cwd: frontendCwd,
        generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
        sources: [
          {
            id: "working-tree",
            kind: "working-tree",
            title: "Uncommitted",
            baseRef: "HEAD",
            headRef: null,
            diff: "diff --git a/src/App.tsx b/src/App.tsx\n--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-a\n+b\n",
            files: [
              {
                path: "src/App.tsx",
                previousPath: null,
                changeType: "change",
                additions: 1,
                deletions: 1,
              },
            ],
            diffHash: "fe-hash",
            truncated: false,
          },
        ],
      }),
    ),
  );

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div className="flex h-[600px] flex-col">
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );

  // refreshStatus must opt out of duplicate global failure toast reporting.
  const refreshStatusRegistrations = state.atomCommandOptions.filter(
    (entry) =>
      entry.options !== undefined &&
      typeof entry.options === "object" &&
      (entry.options as { reportFailure?: boolean }).reportFailure === false,
  );
  expect(refreshStatusRegistrations.length).toBeGreaterThanOrEqual(1);

  // 1. Initial status failed -> clicking Refresh diff recovers status and restores the sub-repo selector.
  statusPhase = "v1";
  await userEvent.click(screen.getByRole("button", { name: "Refresh diff" }));
  await expect.element(screen.getByText("feat/old", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Repository: frontend" })).toBeVisible();

  // 2. Manual refresh on a remote sub-repo refreshes both sub-repo cwd and parent root cwd, updating branch badge.
  state.atomCommandCalls = [];
  statusPhase = "v2";
  await userEvent.click(screen.getByRole("button", { name: "Refresh diff" }));
  await expect.element(screen.getByText("feat/new", { exact: true })).toBeVisible();
  const refreshedCwds = state.atomCommandCalls
    .map((entry) => (entry.payload as { input?: { cwd?: string } })?.input?.cwd)
    .filter((value): value is string => typeof value === "string");
  expect(refreshedCwds).toContain(frontendCwd);
  expect(refreshedCwds).toContain(cwd);
});
