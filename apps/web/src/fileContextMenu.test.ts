import {
  AuthFilesystemReadScope,
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveFileContextMenuAbsolutePath, useFileContextMenu } from "./fileContextMenu";
import type { RemoteOpenResolution } from "./remoteOpen";

const state = vi.hoisted(() => ({
  remoteOpen: { state: { mode: "local-exec" }, isResolved: true } as RemoteOpenResolution,
  canReadFiles: true,
  openInEditor: vi.fn(async () => ({ _tag: "Success" })),
  openRemoteEditorUrl: vi.fn(async (_url: string) => true),
  openFile: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({
    availableEditors: ["cursor", "file-manager"],
    shellRevealInFileManager: true,
    shellRevealInFileManagerKind: "xdg-open",
    environment: { platform: { os: "linux" } },
  }),
}));
vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useMessages: () => (text: string) => text,
}));
vi.mock(import("./state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) =>
    scope === AuthFilesystemReadScope ? state.canReadFiles : true,
  readEnvironmentScope: (_environmentId: unknown, scope: string) =>
    scope === AuthFilesystemReadScope ? state.canReadFiles : true,
}));
vi.mock("./rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({ openFile: state.openFile }),
  },
}));
vi.mock("./editorMenuIcons", () => ({ useEditorMenuIcons: () => new Map() }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.openInEditor }));
vi.mock(import("./remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => state.remoteOpen,
  useRemoteCapableEditors: () => ["vscode"],
  openRemoteEditorUrl: state.openRemoteEditorUrl,
}));

const BASE_TARGET = {
  environmentId: EnvironmentId.make("environment-local"),
  filePath: "src/index.ts",
  workspaceRoot: "/workspace/project",
};

const REMOTE_THREAD_REF: ScopedThreadRef = {
  environmentId: BASE_TARGET.environmentId,
  threadId: ThreadId.make("remote-thread"),
};

beforeEach(() => {
  state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
  state.canReadFiles = true;
  state.openInEditor.mockClear();
  state.openRemoteEditorUrl.mockClear();
  state.openFile.mockClear();
});

describe("resolveFileContextMenuAbsolutePath", () => {
  it("strips the repository prefix when the repo root is nested in the workspace", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: "/workspace/project/packages/app",
        repositoryRoot: "/workspace/project",
        filePath: "packages/app/src/index.ts",
      }),
    ).toBe("/workspace/project/packages/app/src/index.ts");
  });

  it("returns null for paths outside the workspace when a repository root is set", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: "/workspace/project/packages/app",
        repositoryRoot: "/workspace/project",
        filePath: "other/src/index.ts",
      }),
    ).toBeNull();
  });

  it("rejects absolute paths without a workspace root, matching diff path resolution", () => {
    expect(
      resolveFileContextMenuAbsolutePath({
        ...BASE_TARGET,
        workspaceRoot: undefined,
        filePath: "/absolute/src/index.ts",
      }),
    ).toBeNull();
  });
});

describe("useFileContextMenu", () => {
  it.each<[string, RemoteOpenResolution]>([
    ["remote-unavailable", { state: { mode: "remote-unavailable" }, isResolved: true }],
    ["unresolved", { state: { mode: "local-exec" }, isResolved: false }],
  ])("offers no open actions when remote open is %s", async (_mode, resolution) => {
    state.remoteOpen = resolution;
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET)).toEqual([]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:vscode", BASE_TARGET);
    expect(state.openInEditor).not.toHaveBeenCalled();
  });

  it("opens files over SSH remote links instead of on the server host", async () => {
    state.remoteOpen = {
      state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "me" } },
      isResolved: true,
    };
    state.openInEditor.mockClear();
    state.openRemoteEditorUrl.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET)).toEqual([
      {
        id: "open-with",
        label: "Open with",
        children: [{ id: "editor:vscode", label: "VS Code" }],
      },
    ]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:vscode", BASE_TARGET);
    await menu.activate("editor:vscode", { ...BASE_TARGET, filePath: "src", isDirectory: true });
    expect(state.openInEditor).not.toHaveBeenCalled();
    expect(state.openRemoteEditorUrl.mock.calls).toEqual([
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src/index.ts:1:1"],
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src?windowId=_blank"],
    ]);
  });

  it("opens files on the server host when remote open is local-exec", async () => {
    state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(menu.buildItems(BASE_TARGET).map((item) => item.id)).toEqual([
      "open",
      "reveal-in-folder",
      "open-with",
    ]);
    await menu.activate("open", BASE_TARGET);
    expect(state.openInEditor).toHaveBeenCalledWith({
      environmentId: BASE_TARGET.environmentId,
      input: { cwd: "/workspace/project/src/index.ts", editor: "file-manager" },
    });
  });

  it.each<[string, RemoteOpenResolution]>([
    ["local-exec", { state: { mode: "local-exec" }, isResolved: true }],
    [
      "remote-links",
      {
        state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "me" } },
        isResolved: true,
      },
    ],
    ["remote-unavailable", { state: { mode: "remote-unavailable" }, isResolved: true }],
  ])(
    "routes .zxcz-remote files to read-only preview and suppresses host/SSH launchers under %s",
    async (_mode, resolution) => {
      state.remoteOpen = resolution;
      const menu = useFileContextMenu(BASE_TARGET.environmentId);
      const remoteSubRepoTarget = {
        environmentId: BASE_TARGET.environmentId,
        filePath: "src/App.tsx",
        workspaceRoot: "/srv/.zxcz-remote/umbrella-ui/frontend",
        previewWorkspaceRoot: "/srv/.zxcz-remote/umbrella-ui",
        threadRef: REMOTE_THREAD_REF,
      };

      expect(menu.buildItems(remoteSubRepoTarget)).toEqual([
        { id: "open", label: "Open read-only preview" },
      ]);
      await menu.activate("open", remoteSubRepoTarget);
      await menu.activate("reveal-in-folder", remoteSubRepoTarget);
      await menu.activate("editor:vscode", remoteSubRepoTarget);

      expect(state.openFile).toHaveBeenCalledExactlyOnceWith(
        REMOTE_THREAD_REF,
        "frontend/src/App.tsx",
        undefined,
      );
      expect(state.openInEditor).not.toHaveBeenCalled();
      expect(state.openRemoteEditorUrl).not.toHaveBeenCalled();
    },
  );

  it("fails closed for .zxcz-remote directories, root, traversal, and missing read scope", async () => {
    state.remoteOpen = {
      state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "me" } },
      isResolved: true,
    };
    const menu = useFileContextMenu(BASE_TARGET.environmentId);
    const remoteBase = {
      environmentId: BASE_TARGET.environmentId,
      workspaceRoot: "/srv/.zxcz-remote/proj-1",
    };
    const invalidTargets = [
      { ...remoteBase, filePath: "src", isDirectory: true, threadRef: REMOTE_THREAD_REF },
      { ...remoteBase, filePath: "src/", threadRef: REMOTE_THREAD_REF },
      { ...remoteBase, filePath: ".", threadRef: REMOTE_THREAD_REF },
      { ...remoteBase, filePath: "../secret.ts", threadRef: REMOTE_THREAD_REF },
      {
        ...remoteBase,
        environmentId: EnvironmentId.make("environment-other"),
        filePath: "src/index.ts",
        threadRef: REMOTE_THREAD_REF,
      },
      { ...remoteBase, filePath: "src/index.ts" },
    ];
    for (const target of invalidTargets) {
      expect(menu.buildItems(target)).toEqual([]);
      await menu.activate("open", target);
      await menu.activate("editor:vscode", target);
    }

    // Preserves line numbers for file:// URI targets on remote placeholders.
    const fileUriTarget = {
      ...remoteBase,
      filePath: "file:///srv/.zxcz-remote/proj-1/src/index.ts#L42",
      threadRef: REMOTE_THREAD_REF,
    };
    expect(menu.buildItems(fileUriTarget)).toEqual([
      { id: "open", label: "Open read-only preview" },
    ]);
    await menu.activate("open", fileUriTarget);
    expect(state.openFile).toHaveBeenCalledExactlyOnceWith(REMOTE_THREAD_REF, "src/index.ts", 42);
    state.openFile.mockClear();

    state.canReadFiles = false;
    const deniedMenu = useFileContextMenu(BASE_TARGET.environmentId);
    const validTarget = { ...remoteBase, filePath: "src/index.ts", threadRef: REMOTE_THREAD_REF };
    expect(deniedMenu.buildItems(validTarget)).toEqual([]);
    await deniedMenu.activate("open", validTarget);
    expect(state.openFile).not.toHaveBeenCalled();
    expect(state.openInEditor).not.toHaveBeenCalled();
    expect(state.openRemoteEditorUrl).not.toHaveBeenCalled();
  });
});
