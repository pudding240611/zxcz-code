import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AuthEnvironmentScope,
  type EditorId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { useRightPanelStore } from "../rightPanelStore";

const state = vi.hoisted(() => ({
  allowed: true,
  readAllowed: true,
  listeners: new Set<() => void>(),
  openEditor: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  search: vi.fn(),
  choose: vi.fn(),
  openFile: vi.fn(),
  openExternal: vi.fn(),
  copy: vi.fn(),
  pullRequests: [] as ThreadPullRequestLink[],
}));

vi.mock(import("../state/use-atom-query-runner"), async (original) => ({
  ...(await original()),
  useAtomQueryRunner: (() => state.search) as never,
}));
vi.mock(import("../state/use-atom-command"), async (original) => {
  const { threadEnvironment } = await import("../state/threads");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === threadEnvironment.linkPullRequest
        ? state.link
        : command === threadEnvironment.unlinkPullRequest
          ? state.unlink
          : state.openEditor) as never,
  };
});
vi.mock(import("../state/session"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    id !== null &&
    (scope === AuthOrchestrationOperateScope
      ? id !== threadRef.environmentId || state.allowed
      : scope === AuthFilesystemReadScope
        ? id !== threadRef.environmentId || state.readAllowed
        : true);
  return {
    ...(await original()),
    readEnvironmentScope,
    useEnvironmentScope: (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(id, scope),
      ),
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(() => serverConfig);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
    environmentServerConfigsAtom: Atom.make(
      () => new Map([[threadRef.environmentId, serverConfig]]),
    ) as never,
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: (() => ({ pullRequests: state.pullRequests })) as never,
  useProjects: (() => [{ id: projectId, environmentId: threadRef.environmentId }]) as never,
}));
vi.mock(import("../remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("../hooks/useLocalStorage"), async (original) => ({
  ...(await original()),
  useLocalStorage: (() => ["vscode", vi.fn()]) as never,
  getLocalStorageItem: (() => "vscode") as never,
}));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () =>
    ({
      contextMenu: { show: state.choose },
      shell: { openExternal: state.openExternal },
    }) as never,
}));
vi.mock(import("../env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock(import("@t3tools/client-runtime/change-request-links"), async (original) => ({
  ...(await original()),
  resolvePullRequestPreviewTarget: () => null,
  findProjectForChangeRequest: ((projects: readonly { id: ProjectId }[]) => projects[0]) as never,
}));

import ChatMarkdown from "./ChatMarkdown";
import { MarkdownFileLink } from "./chat/MarkdownFileLink";

const threadRef = {
  environmentId: EnvironmentId.make("selected"),
  threadId: ThreadId.make("thread"),
};
const projectId = ProjectId.make("project");
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "example/repo",
  number: 42,
  url: "https://github.com/example/repo/pull/42",
  source: "manual",
  linkedAt: "2026-09-08T00:00:00.000Z",
  snapshot: null,
  stack: null,
};
const serverConfig = {
  availableEditors: ["vscode", "file-manager"] as readonly EditorId[],
  shellRevealInFileManager: true,
  shellRevealInFileManagerKind: "xdg-open",
  environment: { platform: { os: "linux" }, capabilities: {} },
};

function setup() {
  using stack = new DisposableStack();
  state.allowed = true;
  state.readAllowed = true;
  state.listeners.clear();
  state.pullRequests = [];
  state.openEditor.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.link.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.unlink.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.search.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  state.choose.mockReset().mockResolvedValue(null);
  state.openFile.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
  state.copy.mockReset().mockResolvedValue(undefined);
  const { openFile } = useRightPanelStore.getState();
  useRightPanelStore.setState({ openFile: state.openFile });
  stack.defer(() => useRightPanelStore.setState({ openFile }));
  stack.use(vi.spyOn(navigator.clipboard, "writeText").mockImplementation(state.copy));
  stack.use(
    vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      const item = items[0]!;
      await state.copy(await (await item.getType("text/plain")).text());
    }),
  );
  return stack.move();
}

async function renderMarkdown(text: string, cwd = "/work") {
  const screen = await render(<ChatMarkdown cwd={cwd} threadRef={threadRef} text={text} />);
  const anchor = () => screen.container.querySelector("a")!;
  return Object.assign(screen, {
    anchor,
    openContextMenu: () =>
      act(async () => {
        anchor().dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      }),
  });
}

function offeredActions() {
  return state.choose.mock.lastCall![0].map((item: { id: string }) => item.id);
}

async function setAllowed(allowed: boolean) {
  await act(async () => {
    state.allowed = allowed;
    for (const listener of state.listeners) listener();
  });
}

it("removes host actions after revocation while keeping file preview and copying", async () => {
  using _setup = setup();
  await using screen = await renderMarkdown("[Readme](docs/readme.md)");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["open", "reveal", "copy-relative", "copy-full"]);
  await setAllowed(false);
  state.choose.mockResolvedValue("copy-full");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["copy-relative", "copy-full"]);
  await vi.waitFor(() => expect(state.copy).toHaveBeenCalledWith("/work/docs/readme.md"));
  await act(async () => screen.anchor().click());
  expect(state.openFile).toHaveBeenCalledWith(threadRef, "docs/readme.md", undefined);
  expect(state.openEditor).not.toHaveBeenCalled();
});

it.each(["[Docs](https://example.com/docs)", "[Readme](docs/readme.md)"])(
  "tells the native menu for %s whether the keyboard opened it",
  async (text) => {
    using _setup = setup();
    await using screen = await renderMarkdown(text);
    screen.anchor().focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(state.choose.mock.lastCall?.[2]).toBe("keyboard"));
    await userEvent.click(screen.anchor(), { button: "right" });
    await vi.waitFor(() => expect(state.choose.mock.lastCall?.[2]).toBe("mouse"));
  },
);

it("does not launch an editor after revocation during a native context menu", async () => {
  using _setup = setup();
  let choose: (action: string) => void = () => {
    throw new Error("Menu not opened");
  };
  state.choose.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        choose = resolve;
      }),
  );
  await using screen = await renderMarkdown("[Readme](docs/readme.md)");
  await screen.openContextMenu();
  expect(offeredActions()).toContain("open");
  await act(async () => {
    state.allowed = false;
    choose("open");
  });
  expect(state.openEditor).not.toHaveBeenCalled();
});

it("does not reveal a file after revocation during its workspace lookup", async () => {
  using _setup = setup();
  let finishLookup: () => void = () => {
    throw new Error("Lookup not started");
  };
  state.search.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishLookup = () => resolve(AsyncResult.success({ entries: [] }));
      }),
  );
  state.choose.mockResolvedValue("reveal");
  await using screen = await renderMarkdown("[Readme](readme.md)");
  await screen.openContextMenu();
  expect(state.search).toHaveBeenCalledOnce();
  await act(async () => {
    state.allowed = false;
    finishLookup();
  });
  expect(state.openEditor).not.toHaveBeenCalled();
});

it.each(["link-to-thread", "unlink-from-thread"])(
  "rechecks %s after a native context menu returns",
  async (action) => {
    using _setup = setup();
    state.pullRequests = action === "unlink-from-thread" ? [linkedPullRequest] : [];
    const command = action === "link-to-thread" ? state.link : state.unlink;
    let choose: (action: string) => void = () => {
      throw new Error("Menu not opened");
    };
    state.choose.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          choose = resolve;
        }),
    );
    await using screen = await renderMarkdown(`[Review](${linkedPullRequest.url})`);
    await screen.openContextMenu();
    expect(offeredActions()).toContain(action);
    await act(async () => {
      state.allowed = false;
      choose(action);
    });
    expect(command).not.toHaveBeenCalled();

    await setAllowed(true);
    state.choose.mockResolvedValue(action);
    await screen.openContextMenu();
    await vi.waitFor(() =>
      expect(command).toHaveBeenCalledExactlyOnceWith({
        environmentId: threadRef.environmentId,
        input: expect.objectContaining({
          threadId: threadRef.threadId,
          repository: "example/repo",
          number: 42,
        }),
      }),
    );
  },
);

it("preserves keyboard activation of a file-options button", async () => {
  using _setup = setup();
  await using screen = await render(
    <MarkdownFileLink
      environmentId={null}
      href="readme.md"
      targetPath="readme.md"
      iconPath="readme.md"
      workspaceRelativePath="readme.md"
      panelPath={null}
      label="Readme"
      copyMarkdown="[Readme](readme.md)"
      theme="dark"
      onOpenInPanel={vi.fn()}
      resolveDragPath={async () => "/work/readme.md"}
      resolveCopyPaths={async () => ({ relativePath: "readme.md", fullPath: "/work/readme.md" })}
      openInEditorMenuLabel="Open in editor"
    />,
  );
  const button = screen.container.querySelector("button")!;
  button.focus();
  for (const key of ["{Enter}", " "]) {
    await userEvent.keyboard(key);
    await vi.waitFor(() => expect(state.choose.mock.lastCall?.[2]).toBe("keyboard"));
    state.choose.mockClear();
  }
  await userEvent.click(button);
  await vi.waitFor(() => expect(state.choose.mock.lastCall?.[2]).toBe("mouse"));
});

it("opens an editor link over the desktop bridge on a click and on a middle-click", async () => {
  using _setup = setup();
  const href = "vscode://file/work/docs/readme.md:3";
  await using screen = await renderMarkdown(`[Open in editor](${href})`);
  for (const [type, button] of [
    ["click", 0],
    ["auxclick", 1],
  ] as const) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
    await act(async () => screen.anchor().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(state.openExternal).toHaveBeenLastCalledWith(href);
  }
  expect(state.openExternal).toHaveBeenCalledTimes(2);
});

it("hides host reveal and routes remote .zxcz-remote file links to read-only preview", async () => {
  using _setup = setup();
  const remoteCwd = "/srv/.zxcz-remote/umbrella-ui";
  await using screen = await renderMarkdown("[App](frontend/src/App.tsx#L42)", remoteCwd);
  state.choose.mockResolvedValueOnce("open");
  await screen.openContextMenu();
  expect(offeredActions()).toEqual(["open", "copy-relative", "copy-full"]);
  expect(state.choose.mock.lastCall?.[0][0]).toMatchObject({
    id: "open",
    label: "Open read-only preview",
  });
  await vi.waitFor(() =>
    expect(state.openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "frontend/src/App.tsx", 42),
  );
  expect(state.openEditor).not.toHaveBeenCalled();

  // Revoking filesystem read scope degrades the chip to a file-options button without preview.
  await act(async () => {
    state.readAllowed = false;
    for (const listener of state.listeners) listener();
  });
  expect(screen.container.querySelector("a")).toBeNull();
  const optionsButton = screen.container.querySelector("button")!;
  await act(async () => {
    optionsButton.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 10,
      }),
    );
  });
  expect(offeredActions()).toEqual(["copy-relative", "copy-full"]);
  expect(state.openEditor).not.toHaveBeenCalled();
});

it("routes vscode:// editor links targeting .zxcz-remote to read-only preview instead of shell.openExternal", async () => {
  using _setup = setup();
  const remoteCwd = "/srv/.zxcz-remote/umbrella-ui";
  const href = `vscode://file${remoteCwd}/frontend/src/App.tsx:21`;
  await using screen = await renderMarkdown(`[Open remote](${href})`, remoteCwd);
  for (const [type, button] of [
    ["click", 0],
    ["auxclick", 1],
  ] as const) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
    await act(async () => screen.anchor().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  }
  expect(state.openExternal).not.toHaveBeenCalled();
  expect(state.openEditor).not.toHaveBeenCalled();
  expect(state.openFile).toHaveBeenNthCalledWith(1, threadRef, "frontend/src/App.tsx", 21);
  expect(state.openFile).toHaveBeenNthCalledWith(2, threadRef, "frontend/src/App.tsx", 21);
});
