import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";

import { FilePreviewLoading, FilePreviewNotice } from "../features/files/FilePreviewFeedback";
import {
  downloadAttachmentForPreview,
  type AttachmentPreviewFile,
} from "../lib/attachmentDownload";
import {
  getEnvironmentGatewayHeadersVersion,
  sameOriginHeadersForEnvironmentUrl,
  subscribeEnvironmentGatewayHeaders,
} from "../lib/environmentGatewayHeaders";
import { webViewDecelerationRate } from "../lib/webViewDecelerationRate";

export function PdfPreview(props: {
  readonly uri: string;
  readonly environmentId?: EnvironmentId | null;
}) {
  const gt = useGT();
  const [webViewError, setWebViewError] = useState<string | null>(null);
  const [downloadState, setDownloadState] = useState<{
    readonly key: string;
    readonly file: AttachmentPreviewFile | null;
    readonly error: string | null;
  } | null>(null);
  const gatewayVersion = useSyncExternalStore(
    subscribeEnvironmentGatewayHeaders,
    getEnvironmentGatewayHeadersVersion,
    getEnvironmentGatewayHeadersVersion,
  );
  const headers = sameOriginHeadersForEnvironmentUrl(props.environmentId, props.uri);
  const needsRedirectSafeDownload = headers !== undefined && /^https?:\/\//i.test(props.uri);
  const requestKey = `${props.environmentId ?? ""}:${props.uri}:${gatewayVersion}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads gateway-authenticated PDFs with redirect:"manual" so WebView never receives service-token headers
  useEffect(() => {
    if (!needsRedirectSafeDownload) return;
    const controller = new AbortController();
    let ownedFile: AttachmentPreviewFile | null = null;
    void downloadAttachmentForPreview({
      url: props.uri,
      environmentId: props.environmentId,
      attachment: { name: "preview.pdf", mimeType: "application/pdf" },
      signal: controller.signal,
    }).then(
      (downloaded) => {
        if (controller.signal.aborted) {
          downloaded?.dispose();
          return;
        }
        ownedFile = downloaded;
        setDownloadState({ key: requestKey, file: downloaded, error: null });
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setDownloadState({
          key: requestKey,
          file: null,
          error: cause instanceof Error ? cause.message : gt("The PDF could not be loaded."),
        });
      },
    );
    return () => {
      controller.abort();
      ownedFile?.dispose();
    };
  }, [needsRedirectSafeDownload, requestKey, props.uri, props.environmentId, gt]);

  const activeDownload = downloadState?.key === requestKey ? downloadState : null;
  const localFile = activeDownload?.file ?? null;
  const error = needsRedirectSafeDownload ? (activeDownload?.error ?? webViewError) : webViewError;

  if (needsRedirectSafeDownload && localFile === null) {
    if (error) {
      return (
        <View className="flex-1 bg-card">
          <FilePreviewNotice title={gt("Could not load PDF")}>{error}</FilePreviewNotice>
        </View>
      );
    }
    return <FilePreviewLoading message={gt("Loading PDF...")} background="card" />;
  }

  const resolvedUri = needsRedirectSafeDownload ? localFile!.uri : props.uri;

  return (
    <View className="flex-1 bg-card">
      {error ? (
        <FilePreviewNotice title={gt("Could not load PDF")}>{error}</FilePreviewNotice>
      ) : null}
      <WebView
        source={{ uri: resolvedUri }}
        originWhitelist={["*"]}
        allowingReadAccessToURL={needsRedirectSafeDownload ? resolvedUri : undefined}
        automaticallyAdjustContentInsets={false}
        decelerationRate={webViewDecelerationRate}
        contentInsetAdjustmentBehavior="never"
        startInLoadingState
        onError={(event) =>
          setWebViewError(event.nativeEvent.description || gt("The PDF could not be loaded."))
        }
        onHttpError={(event) =>
          setWebViewError(
            gt("The server returned HTTP {statusCode}.", {
              statusCode: event.nativeEvent.statusCode,
            }),
          )
        }
        renderLoading={() => (
          <FilePreviewLoading message={gt("Loading PDF...")} background="card" />
        )}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
