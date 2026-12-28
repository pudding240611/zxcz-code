import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowedScopes: new Map<string, Set<string>>(),
  run: vi.fn(),
  openFile: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
}));

vi.mock("react", () => ({ useCallback: (callback: unknown) => callback }));
vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({ openFile: state.openFile }),
  },
}));
vi.mock("./state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.allowedScopes.get(environmentId)?.has(scope) ?? false,
}));
vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: vi.fn(),
}));

import {
  extractRemotePlaceholderRoot,
  isRemoteWorkspacePlaceholderPath,
  RemoteFilePreviewUnavailableError,
  resolveRemoteWorkspacePreviewTarget,
  useOpenInPreferredEditor,
} from "./editorPreferences";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const remoteRoot = "/srv/.zxcz-remote/umbrella-ui";
const secondaryThreadRef: ScopedThreadRef = {
  environmentId: secondary,
  threadId: ThreadId.make("thread-1"),
};

function grantScope(environmentId: EnvironmentId, scope: string) {
  const scopes = state.allowedScopes.get(environmentId) ?? new Set<string>();
  scopes.add(scope);
  state.allowedScopes.set(environmentId, scopes);
}

function revokeScope(environmentId: EnvironmentId, scope: string) {
  state.allowedScopes.get(environmentId)?.delete(scope);
}

beforeEach(() => {
  state.allowedScopes.clear();
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.openFile.mockReset();
  state.getPreference.mockReset().mockReturnValue(null);
  state.setPreference.mockReset();
});

it("does not use another environment's grant or change preferences when denied", async () => {
  grantScope(primary, AuthOrchestrationOperateScope);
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
  grantScope(secondary, AuthOrchestrationOperateScope);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  revokeScope(secondary, AuthOrchestrationOperateScope);
  expect((await open("/work/readme.md:5"))._tag).toBe("Failure");
  expect(state.run).not.toHaveBeenCalled();

  grantScope(secondary, AuthOrchestrationOperateScope);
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
    grantScope(secondary, AuthOrchestrationOperateScope);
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
    grantScope(secondary, AuthOrchestrationOperateScope);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await open(uri);
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  },
);

describe("remote workspace placeholder routing", () => {
  it("detects .zxcz-remote placeholders and rejects root, directory, traversal, and cross-project paths", () => {
    expect(isRemoteWorkspacePlaceholderPath(`${remoteRoot}/src/a.ts:42`)).toBe(true);
    expect(isRemoteWorkspacePlaceholderPath(`file://${remoteRoot}/sub/src/a.ts#L12`)).toBe(true);
    expect(isRemoteWorkspacePlaceholderPath(`vscode://file${remoteRoot}/src/a.ts:42`)).toBe(true);
    expect(isRemoteWorkspacePlaceholderPath("vscode://file/srv/.zxcz-remote/../etc/passwd")).toBe(
      true,
    );
    expect(extractRemotePlaceholderRoot(`${remoteRoot}/frontend/src/App.tsx`)).toBe(remoteRoot);
    expect(isRemoteWorkspacePlaceholderPath("/work/project/src/a.ts")).toBe(false);
    expect(isRemoteWorkspacePlaceholderPath(null)).toBe(false);
    for (const invalid of [
      remoteRoot,
      `${remoteRoot}/`,
      `${remoteRoot}/.`,
      `${remoteRoot}/src/`,
      `${remoteRoot}/src/../secret.ts`,
      `file://${remoteRoot}/src/../secret.ts`,
      `file://${remoteRoot}/src/%2e%2e/secret.ts`,
      `vscode://file${remoteRoot}/src/%2e%2e/secret.ts`,
      "/srv/.zxcz-remote/other/src/a.ts",
      "~/secret.ts",
    ]) {
      expect(resolveRemoteWorkspacePreviewTarget(invalid, remoteRoot)).toBeNull();
    }
  });

  it.each([
    [`${remoteRoot}/src/index.ts:42`, "src/index.ts", 42],
    [`${remoteRoot}/frontend/src/App.tsx:18:3`, "frontend/src/App.tsx", 18],
    [`file://${remoteRoot}/frontend/read%20me.md#L9C2`, "frontend/read me.md", 9],
    [`file://${remoteRoot}/docs/guide.md:27`, "docs/guide.md", 27],
    [`file://${remoteRoot}/docs/report%3A42.txt`, "docs/report:42.txt", undefined],
    [`vscode://file${remoteRoot}/frontend/src/App.tsx:14`, "frontend/src/App.tsx", 14],
    [`${remoteRoot}/README.md`, "README.md", undefined],
  ])(
    "routes %s to in-app read-only preview with AuthFilesystemReadScope only",
    async (targetPath, expectedRelativePath, expectedLine) => {
      grantScope(secondary, AuthFilesystemReadScope);
      const open = useOpenInPreferredEditor(secondary, [], remoteRoot, secondaryThreadRef);
      expect(await open(targetPath)).toMatchObject({ _tag: "Success", value: "in-app-preview" });
      expect(state.openFile).toHaveBeenCalledExactlyOnceWith(
        secondaryThreadRef,
        expectedRelativePath,
        expectedLine,
      );
      expect(state.run).not.toHaveBeenCalled();
    },
  );

  it("enforces AuthFilesystemReadScope and fails closed on unmappable remote targets", async () => {
    grantScope(secondary, AuthOrchestrationOperateScope);
    const denied = await useOpenInPreferredEditor(
      secondary,
      ["vscode"],
      remoteRoot,
      secondaryThreadRef,
    )(`${remoteRoot}/src/index.ts:42`);
    assert(denied._tag === "Failure");
    expect(Cause.squash(denied.cause)).toBeInstanceOf(EnvironmentAuthorizationError);
    expect(Cause.squash(denied.cause)).toMatchObject({ requiredScope: AuthFilesystemReadScope });

    grantScope(secondary, AuthFilesystemReadScope);
    const failures = [
      useOpenInPreferredEditor(secondary, ["vscode"], remoteRoot)(`${remoteRoot}/src/index.ts`),
      useOpenInPreferredEditor(secondary, ["vscode"], remoteRoot, {
        environmentId: primary,
        threadId: ThreadId.make("thread-other"),
      })(`${remoteRoot}/src/index.ts`),
      ...[remoteRoot, `${remoteRoot}/src/../escape.ts`, "/srv/.zxcz-remote/other/a.ts"].map((p) =>
        useOpenInPreferredEditor(secondary, ["vscode"], remoteRoot, secondaryThreadRef)(p),
      ),
    ];
    for (const result of await Promise.all(failures)) {
      assert(result._tag === "Failure");
      expect(Cause.squash(result.cause)).toBeInstanceOf(RemoteFilePreviewUnavailableError);
    }
    expect(state.openFile).not.toHaveBeenCalled();
    expect(state.run).not.toHaveBeenCalled();
  });
});
