import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  openedLinks: [] as string[],
  openWindow: null as ((event: { nativeEvent: { targetUrl: string } }) => void) | null,
  webViewProps: null as Record<string, unknown> | null,
}));

type Children = { children?: ReactNode };

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: Children) => <div>{children}</div>,
  Pressable: ({ children }: Children) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: Record<string, unknown> & { onOpenWindow: typeof harness.openWindow }) => {
    harness.openWindow = props.onOpenWindow;
    harness.webViewProps = props;
    return null;
  },
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({ useUnadjustedBottomInset: () => 0 }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));
vi.mock("../../lib/htmlRenderTheme", () => ({
  mobileHtmlRenderTheme: () => ({ variables: {} }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({}),
}));
vi.mock("../../state/assets", () => ({
  useAssetUrlState: () => ({ _tag: "Initial" }),
  useRefreshAssetUrl: () => async () => null,
}));
vi.mock("../../native/useOpenPullRequest", () => ({
  useOpenPullRequest: () => async (url: string) => {
    harness.openedLinks.push(url);
    return true;
  },
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));

import { HtmlRenderWebView } from "./HtmlRenderWebView";

it("opens a render's issue link the way the thread's own links open", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(<HtmlRenderWebView uri="https://assets.test/render.html" title="Links" nested />),
  );

  const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
  await act(async () => harness.openWindow?.({ nativeEvent: { targetUrl: issueUrl } }));

  expect(harness.openedLinks).toEqual([issueUrl]);

  // Privacy hardening: Safe Browsing disabled, link previews disabled, incognito enabled, subframes blocked.
  expect(harness.webViewProps?.fraudulentWebsiteWarningEnabled).toBe(false);
  expect(harness.webViewProps?.allowsLinkPreview).toBe(false);
  expect(harness.webViewProps?.incognito).toBe(true);
  const shouldLoad = harness.webViewProps?.onShouldStartLoadWithRequest as (req: {
    url: string;
    isTopFrame?: boolean;
  }) => boolean;
  expect(shouldLoad({ url: "https://assets.test/render.html", isTopFrame: true })).toBe(true);
  expect(shouldLoad({ url: "https://assets.test/render.html#section", isTopFrame: true })).toBe(
    true,
  );
  expect(shouldLoad({ url: "https://evil.example/iframe.html", isTopFrame: false })).toBe(false);
  expect(shouldLoad({ url: "https://assets.test/render.html", isTopFrame: false })).toBe(false);
  expect(shouldLoad({ url: "https://evil.example/other.html", isTopFrame: true })).toBe(false);

  await act(async () => root.unmount());
});
