import * as NodeModule from "node:module";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

function Contents(props: { readonly children?: ReactNode }) {
  return <>{props.children}</>;
}

vi.mock("@expo/ui/jetpack-compose", () => ({
  Box: Contents,
  Icon: () => <span data-native-icon aria-hidden="true" />,
  IconButton: (props: {
    readonly enabled?: boolean;
    readonly modifiers: ReadonlyArray<{ readonly contentDescription?: string }>;
    readonly children?: ReactNode;
    readonly onClick?: () => void;
  }) => (
    <button
      onClick={props.onClick}
      disabled={props.enabled === false}
      aria-label={
        props.modifiers.find((modifier) => modifier.contentDescription)?.contentDescription
      }
    >
      {props.children}
    </button>
  ),
  RNHostView: Contents,
}));
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
  semantics: (props: { readonly contentDescription: string }) => props,
  size: () => ({}),
}));
vi.mock("react-native", () => ({
  View: Contents,
  Pressable: (props: {
    readonly accessibilityLabel: string;
    readonly accessibilityRole: string;
    readonly onPress: () => void;
  }) => (
    <button
      role={props.accessibilityRole}
      aria-label={props.accessibilityLabel}
      onClick={props.onPress}
    />
  ),
}));
vi.mock("./AndroidAnchoredMenu.android", () => ({ AndroidAnchoredMenu: () => null }));
vi.mock("./AndroidScreenHeader.android", () => ({ AndroidHeaderIconButton: () => null }));
vi.mock("./AppText", () => ({ AppText: Contents }));
vi.mock("./NativeAppBar.android", () => ({
  NativeAppBar: (props: { readonly title: ReactNode; readonly nativeActions: ReactNode }) => (
    <div>
      {props.title}
      {props.nativeActions}
    </div>
  ),
}));
vi.mock("./useControlTheme", () => ({
  useControlTheme: () => ({ colors: { "--color-header-foreground": "black" } }),
}));
vi.mock("./useToolbarLayout", () => ({
  useToolbarLayout: () => ({ height: 48, paddingTop: 0, paddingBottom: 0 }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps the Android header slots but removes the button when switching to Usage", async () => {
  // Metro supplies numeric asset references; stub the three bundled icon files in this worker.
  const require = NodeModule.createRequire(import.meta.url);
  const previous = require.extensions[".xml"];
  require.extensions[".xml"] = (asset) => {
    asset.exports = 1;
  };
  const { WorkspaceAppBar } = await import("./WorkspaceAppBar.android").finally(() => {
    if (previous) require.extensions[".xml"] = previous;
    else Reflect.deleteProperty(require.extensions, ".xml");
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onOpen = vi.fn();
  try {
    act(() =>
      root.render(
        <WorkspaceAppBar
          title="Threads"
          search={{
            accessibilityLabel: "Search threads",
            active: false,
            field: null,
            onOpen,
            onClose: () => {},
          }}
        />,
      ),
    );

    expect(container.querySelectorAll("button")).toHaveLength(1);
    const search = container.querySelector("button");
    expect(search?.getAttribute("aria-label")).toBe("Search threads");
    act(() => search?.click());
    expect(onOpen).toHaveBeenCalledOnce();
    expect(container.querySelectorAll("[data-native-icon]")).toHaveLength(2);

    act(() => root.render(<WorkspaceAppBar title="Usage" />));

    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.querySelectorAll("[data-native-icon]")).toHaveLength(2);
  } finally {
    act(() => root.unmount());
  }
});
