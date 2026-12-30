import type { EnvironmentId } from "@t3tools/contracts";
import { fetch as expoFetch } from "expo/fetch";
import { T, useGT } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";
import { SafeAreaView } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewLoading } from "./FilePreviewFeedback";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { PdfPreview } from "../../components/PdfPreview";
import { ControlPill } from "../../components/ui/ControlPill";
import { useHardwareBack } from "../../lib/backHandler";
import { isPdfPreviewUri } from "../../lib/pdfPreview";
import {
  getEnvironmentGatewayHeadersVersion,
  isSameOriginAsEnvironmentUrl,
  sameOriginHeadersForEnvironmentUrl,
  subscribeEnvironmentGatewayHeaders,
} from "../../lib/environmentGatewayHeaders";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import { useContentTopInset, useUnadjustedBottomInset } from "../../components/ui/useBarInset";

function escapeHtmlAttribute(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function wrapSandboxedPreviewHtml(raw: string): string {
  // Always enclose untrusted HTML/SVG inside an `<iframe sandbox="" srcdoc="...">` owned by a
  // minimal document whose `<head>` CSP we control, so comments/malformed markup cannot bypass CSP.
  const srcdoc = escapeHtmlAttribute(raw);
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'self' data: about:; img-src data: blob:; style-src 'unsafe-inline'; font-src data:;"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}iframe{border:0;width:100%;height:100%;display:block;}</style></head><body><iframe sandbox="" referrerpolicy="no-referrer" srcdoc="${srcdoc}"></iframe></body></html>`;
}

// expo-file-system File.text() handles Android content:// and percent-encoded file:// URIs.
async function readLocalTextFile(uri: string): Promise<string> {
  const { File } = await import("expo-file-system");
  return new File(uri).text();
}

export function WorkspaceFileWebPreview(props: {
  readonly uri: string | null;
  readonly environmentId?: EnvironmentId | null;
}) {
  const gt = useGT();
  if (props.uri === null) {
    return <FilePreviewLoading message={gt("Preparing preview...")} background="card" />;
  }
  return <DocumentWebPreview key={props.uri} uri={props.uri} environmentId={props.environmentId} />;
}

function DocumentWebPreview(props: {
  readonly uri: string;
  readonly environmentId?: EnvironmentId | null;
}) {
  const headerInset = useContentTopInset();
  const bottomInset = useUnadjustedBottomInset();
  const gt = useGT();
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [linkedPdf, setLinkedPdf] = useState<string | null>(null);

  useHardwareBack(linkedPdf !== null, () => {
    setLinkedPdf(null);
    return true;
  });

  const gatewayVersion = useSyncExternalStore(
    subscribeEnvironmentGatewayHeaders,
    getEnvironmentGatewayHeadersVersion,
    getEnvironmentGatewayHeadersVersion,
  );
  const isPdfDocument = isPdfPreviewUri(props.uri);
  const headers = sameOriginHeadersForEnvironmentUrl(props.environmentId, props.uri);
  const needsRedirectSafeFetch =
    !isPdfDocument && headers !== undefined && /^https?:\/\//i.test(props.uri);
  const needsLocalSandbox = !isPdfDocument && /^(?:file|content):/i.test(props.uri);
  const needsSandboxedFetch = needsRedirectSafeFetch || needsLocalSandbox;
  const fetchKey = `${props.environmentId ?? ""}:${props.uri}:${gatewayVersion}`;
  const [fetchState, setFetchState] = useState<{
    readonly key: string;
    readonly html: string | null;
    readonly error: string | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches gateway-authenticated or local HTML/SVG into a script-free sandboxed iframe so WebView never holds secrets or runs unsandboxed local scripts
  useEffect(() => {
    if (!needsSandboxedFetch) return;
    const currentHeaders = needsRedirectSafeFetch
      ? sameOriginHeadersForEnvironmentUrl(props.environmentId, props.uri)
      : undefined;
    if (needsRedirectSafeFetch && currentHeaders === undefined) return;
    const controller = new AbortController();
    const loadText = async (): Promise<string> => {
      if (needsLocalSandbox) {
        return readLocalTextFile(props.uri);
      }
      const response = await expoFetch(props.uri, {
        headers: { ...currentHeaders! },
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(gt("Preview redirect was blocked."));
      }
      if (!response.ok) {
        throw new Error(
          gt("The server returned HTTP {statusCode}.", { statusCode: response.status }),
        );
      }
      return response.text();
    };
    void loadText()
      .then((text) => {
        if (!controller.signal.aborted) {
          setFetchState({ key: fetchKey, html: text, error: null });
          setLoadProgress(0);
        }
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setLoadProgress(0);
        setFetchState({
          key: fetchKey,
          html: null,
          error: cause instanceof Error ? cause.message : gt("Preview could not be loaded."),
        });
      });
    return () => controller.abort();
  }, [
    needsSandboxedFetch,
    needsRedirectSafeFetch,
    needsLocalSandbox,
    fetchKey,
    props.environmentId,
    props.uri,
    gt,
  ]);

  if (isPdfDocument) {
    return (
      <View className="flex-1" style={{ paddingTop: headerInset }}>
        <View className="flex-1 bg-card" style={{ paddingBottom: bottomInset }}>
          <PdfPreview uri={props.uri} environmentId={props.environmentId} />
        </View>
      </View>
    );
  }

  const activeFetch = fetchState?.key === fetchKey ? fetchState : null;
  const fetchedHtml = activeFetch?.html ?? null;
  const effectiveLoadError = needsSandboxedFetch ? (activeFetch?.error ?? loadError) : loadError;

  if (needsSandboxedFetch && fetchedHtml === null && effectiveLoadError === null) {
    return <FilePreviewLoading message={gt("Preparing preview...")} background="card" />;
  }

  return (
    <View className="relative flex-1 bg-card">
      {linkedPdf ? (
        <View className="flex-1" style={{ paddingTop: headerInset }}>
          <PdfPreview
            key={linkedPdf}
            uri={linkedPdf}
            environmentId={
              isSameOriginAsEnvironmentUrl(linkedPdf, props.uri) ? props.environmentId : null
            }
          />
          <SafeAreaView edges={["bottom"]} className="border-t border-border px-4 py-2">
            <ControlPill
              label={gt("Back to document")}
              variant="pill"
              onPress={() => setLinkedPdf(null)}
            />
          </SafeAreaView>
        </View>
      ) : null}
      <View
        className="flex-1"
        style={linkedPdf ? { display: "none" } : { paddingBottom: bottomInset }}
      >
        <WebView
          source={
            needsSandboxedFetch
              ? { html: wrapSandboxedPreviewHtml(fetchedHtml ?? "") }
              : { uri: props.uri }
          }
          // Keep gateway-fetched and local HTML/SVG script-free and in an opaque origin (no baseUrl)
          // so inline content preserves the asset sandbox policy on both iOS and Android.
          javaScriptEnabled={!needsSandboxedFetch}
          // react-native-webview defaults to "never", which starts the page under the header.
          contentInsetAdjustmentBehavior="automatic"
          decelerationRate={webViewDecelerationRate}
          // Keep originWhitelist ["*"] so react-native-webview never hands blocked links to
          // Linking.openURL before consulting onShouldStartLoadWithRequest.
          originWhitelist={["*"]}
          allowsBackForwardNavigationGestures={!needsSandboxedFetch}
          allowsFullscreenVideo
          allowsInlineMediaPlayback
          setSupportMultipleWindows={false}
          onShouldStartLoadWithRequest={(request) => {
            if (needsSandboxedFetch) {
              return (
                request.url === "about:blank" ||
                request.url === "about:srcdoc" ||
                request.url.startsWith("data:")
              );
            }
            if (request.isTopFrame !== false && isPdfPreviewUri(request.url)) {
              setLinkedPdf(request.url);
              return false;
            }
            return true;
          }}
          startInLoadingState
          onLoadProgress={(event) => {
            setLoadProgress(event.nativeEvent.progress);
          }}
          onLoadStart={() => {
            setLoadProgress(0.05);
            setLoadError(null);
          }}
          onLoadEnd={() => {
            setLoadProgress(0);
          }}
          onError={(event) => {
            setLoadProgress(0);
            setLoadError(event.nativeEvent.description || gt("The file could not be rendered."));
          }}
          renderLoading={() => (
            <View className="absolute inset-0 items-center justify-center bg-card">
              <AppActivityIndicator />
            </View>
          )}
          style={{ flex: 1, backgroundColor: "transparent" }}
        />
        <View pointerEvents="box-none" className="absolute inset-x-0" style={{ top: headerInset }}>
          {loadProgress > 0 && loadProgress < 1 ? <LoadingStrip progress={loadProgress} /> : null}
          {effectiveLoadError ? (
            <View className="border-b border-border bg-card px-4 py-2">
              <Text className="text-xs font-zxcz-bold text-foreground">
                <T>Preview failed</T>
              </Text>
              <Text className="mt-0.5 text-xs leading-snug text-foreground-muted">
                {effectiveLoadError}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}
