import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  readable: new Set<string>(),
  params: {} as Record<string, string>,
  draftSession: vi.fn(),
  openFile: vi.fn(),
  run: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ state: { matches: [{ params: state.params }] } }),
}));
vi.mock("./composerDraftStore", () => ({
  useComposerDraftStore: { getState: () => ({ getDraftSession: state.draftSession }) },
}));
vi.mock("./rightPanelStore", () => ({
  useRightPanelStore: { getState: () => ({ openFile: state.openFile }) },
}));
vi.mock("./state/entities", () => ({
  readThreadShell: () => ({ projectId: "project", worktreePath: null }),
  readProject: () => ({ workspaceRoot: "/work/.zxcz-remote/project" }),
}));
vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthFilesystemReadScope
      ? state.readable.has(environmentId)
      : scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId),
}));
vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: vi.fn(),
}));

import { useOpenInPreferredEditor } from "./editorPreferences";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");

beforeEach(() => {
  state.allowed.clear();
  state.readable.clear();
  state.params = {};
  state.draftSession.mockReset();
  state.openFile.mockReset();
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.getPreference.mockReset().mockReturnValue(null);
  state.setPreference.mockReset();
});

it("opens a remote sub-repository file relative to its active workspace without a shell command", async () => {
  state.readable.add(secondary);
  state.params = { environmentId: secondary, threadId: "thread" };
  const open = useOpenInPreferredEditor(secondary, []);
  const result = await open("/work/.zxcz-remote/project/services/api/src/main.ts");
  expect(result).toMatchObject({ _tag: "Success", value: "remote-preview" });
  expect(state.openFile).toHaveBeenCalledExactlyOnceWith(
    { environmentId: secondary, threadId: "thread" },
    "services/api/src/main.ts",
    undefined,
  );

  const outsideWorkspace = await open("/work/.zxcz-remote/other/src/main.ts");
  expect(outsideWorkspace._tag).toBe("Failure");
  state.readable.clear();
  const denied = await open("/work/.zxcz-remote/project/src/main.ts");
  assert(denied._tag === "Failure");
  expect(Cause.squash(denied.cause)).toMatchObject({ requiredScope: AuthFilesystemReadScope });
  expect(state.openFile).toHaveBeenCalledTimes(1);
  expect(state.run).not.toHaveBeenCalled();
});

it("opens a sub-repository file in the current remote draft", async () => {
  state.readable.add(secondary);
  state.params = { draftId: "draft" };
  state.draftSession.mockReturnValue({
    environmentId: secondary,
    threadId: "draft-thread",
    projectId: "project",
    worktreePath: null,
  });
  const open = useOpenInPreferredEditor(secondary, []);
  await open("/work/.zxcz-remote/project/api/main.ts");
  expect(state.openFile).toHaveBeenCalledExactlyOnceWith(
    { environmentId: secondary, threadId: "draft-thread" },
    "api/main.ts",
    undefined,
  );
  expect(state.run).not.toHaveBeenCalled();
});

it("does not use another environment's grant or change preferences when denied", async () => {
  state.allowed.add(primary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  const result = await open("/work/readme.md");
  assert(result._tag === "Failure");
  const error = Cause.squash(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(state.run).not.toHaveBeenCalled();
  expect(state.getPreference).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("checks revocation and regrant when a retained editor callback is invoked", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  state.allowed.delete(secondary);
  expect((await open("/work/readme.md:5"))._tag).toBe("Failure");
  expect(state.run).not.toHaveBeenCalled();

  state.allowed.add(secondary);
  expect(await open("/work/readme.md:5")).toMatchObject({ _tag: "Success", value: "vscode" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/readme.md:5", editor: "vscode" },
  });
  expect(state.setPreference).toHaveBeenCalledTimes(1);
});

it.each(["read", "write"] as const)(
  "opens an available editor when its preference %s fails",
  async (operation) => {
    state.allowed.add(secondary);
    const preference = operation === "read" ? state.getPreference : state.setPreference;
    preference.mockImplementationOnce(() => {
      throw new Error("Preference storage unavailable");
    });
    using _warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await expect(open("/work/readme.md:5")).resolves.toMatchObject({
      _tag: "Success",
      value: "vscode",
    });
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd: "/work/readme.md:5", editor: "vscode" },
    });
  },
);

it.each([
  ["file:///work/read%20me.md", "/work/read me.md", {}],
  [
    "file://foreign/share/read%20me.md:12#L5",
    String.raw`\\foreign\share\read me.md:12`,
    { line: 5 },
  ],
  ["file:///work/report.txt:12", "/work/report.txt:12", {}],
  ["file:///work/report.txt:12#L5C3", "/work/report.txt:12", { line: 5, column: 3 }],
])(
  "sends a plain exact path for %s to compatible and older servers",
  async (uri, cwd, position) => {
    state.allowed.add(secondary);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await open(uri);
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  },
);
