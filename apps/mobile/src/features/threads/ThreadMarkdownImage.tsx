import { useAtomValue } from "@effect/atom-react";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { createContext, useContext, useEffect, useEffectEvent, useId, useState } from "react";
import { fetch } from "expo/fetch";
import { parse, SvgAst, type JsxAST } from "react-native-svg";
import { Pressable, StyleSheet, View, type ViewStyle } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { AppText as Text } from "../../components/ui/AppText";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { MediaActionsMenu } from "../../components/MediaActionsMenu";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { useMediaActions } from "../../state/mediaActions";
import type { MediaActionsSource } from "../../lib/mediaActionsSource";
import { useAssetUrlState } from "../../state/assets";
import { WorkspaceMutationIdContext } from "./workspaceMutationIdContext";
import { ZoomableImagePressable } from "./ZoomableImagePressable";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { sameOriginHeadersForEnvironmentUrl } from "../../lib/environmentGatewayHeaders";
import { useGatewaySafeUri } from "../../lib/gatewayCachedAsset";
import { filePreviewSourceIdentifier } from "../../lib/filePreviewGallery";
import {
  MARKDOWN_IMAGE_MAX_WIDTH,
  type MarkdownImageDisplaySize,
  resolveMarkdownImageDisplaySize,
  resolveSvgImageSize,
} from "./markdownImageSize";

/** Use known feed width immediately; later image measurement would move already-positioned rows. */
export const MarkdownImageAvailableWidthContext = createContext(0);

type ImageSize = { readonly width: number; readonly height: number };

class SvgLoadError extends Schema.TaggedError<SvgLoadError>()("SvgLoadError", {
  cause: Schema.Defect(),
}) {}

/** Returns true for external remote http(s) or protocol-relative URLs that would leak IP on auto-fetch. */
export function isExternalRemoteMediaUri(uri: string | null | undefined): boolean {
  if (!uri) return false;
  return /^(?:https?:)?\/\//i.test(uri.trim());
}

function externalMediaHost(uri: string): string {
  const normalized = uri.trim().startsWith("//") ? `https:${uri.trim()}` : uri.trim();
  try {
    return new URL(normalized).hostname;
  } catch {
    return "";
  }
}

async function readSvgXml(
  uri: string,
  environmentId: EnvironmentId | null,
  signal: AbortSignal,
  allowExternal = false,
): Promise<string> {
  if (uri.startsWith("data:image/svg+xml")) {
    const comma = uri.indexOf(",");
    if (comma < 0) throw new Error("SVG data URI has no content");
    const content = decodeURIComponent(uri.slice(comma + 1));
    return uri.slice(0, comma).includes(";base64")
      ? new TextDecoder().decode(
          Uint8Array.from(atob(content), (character) => character.charCodeAt(0)),
        )
      : content;
  }
  if (isExternalRemoteMediaUri(uri) && environmentId === null && !allowExternal) {
    throw new Error("External SVG requires explicit approval");
  }
  // expo/fetch, not the runtime HttpClient: it is the one that reads file:// URIs.
  const headers = sameOriginHeadersForEnvironmentUrl(environmentId, uri);
  const response = await fetch(uri, {
    signal,
    ...(headers === undefined ? {} : { headers: { ...headers }, redirect: "manual" }),
  });
  if (!response.ok && !(response.status === 0 && uri.startsWith("file://")))
    throw new Error(`SVG request failed: ${response.status}`);
  return response.text();
}

type SvgDocument = { readonly ast: JsxAST; readonly size: ImageSize | null };

// Feed rows unmount as they scroll away. Only parsed documents outlive their
// readers (for the row that scrolls back); a failed load is dropped with its last
// reader so the next mount fetches again.
const parsedSvgDocumentAtom = Atom.family((_key: string) =>
  Atom.make<SvgDocument | null>(null).pipe(
    Atom.setIdleTTL(60_000),
    Atom.withLabel("mobile:thread-markdown-svg-parsed"),
  ),
);

const svgDocumentAtom = Atom.family((key: string) => {
  const [environmentId, uri, allowExternal] = JSON.parse(key) as [
    EnvironmentId | null,
    string,
    boolean,
  ];
  return Atom.make((get) => {
    const parsed = parsedSvgDocumentAtom(key);
    const cached = get(parsed);
    if (cached !== null) return Effect.succeed(cached);
    return Effect.tryPromise({
      try: async (signal): Promise<SvgDocument> => {
        const xml = await readSvgXml(uri, environmentId, signal, allowExternal);
        signal.throwIfAborted();
        const ast = parse(xml);
        if (!ast) throw new Error("SVG has no root element");
        return { ast, size: resolveSvgImageSize(ast.props) };
      },
      catch: (cause) => new SvgLoadError({ cause }),
    }).pipe(Effect.tap((document) => Effect.sync(() => get.set(parsed, document))));
  }).pipe(Atom.withLabel("mobile:thread-markdown-svg"));
});

const noSvgDocumentAtom = Atom.make(AsyncResult.initial<SvgDocument, SvgLoadError>());

export function ThreadMarkdownImageView(props: {
  readonly environmentId?: EnvironmentId | null;
  readonly uri: string | null;
  readonly sourceKey: string;
  readonly sourceIdentifier?: string;
  readonly cacheKey?: string | undefined;
  readonly unavailable: boolean;
  readonly unavailableDetail?: string | undefined;
  readonly alt: string | null;
  readonly knownSize?: { readonly width: number; readonly height: number } | undefined;
  readonly format?: "svg";
  readonly actionsSource?: MediaActionsSource;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const gt = useGT();
  const withGallery = useFilePreviewGallery();
  const localSourceIdentifier = useId();
  const sourceIdentifier = props.sourceIdentifier ?? localSourceIdentifier;
  const mediaActions = useMediaActions(props.actionsSource);
  const contextWidth = useContext(MarkdownImageAvailableWidthContext);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [approvedExternalUri, setApprovedExternalUri] = useState<string | null>(null);
  const availableWidth =
    measuredWidth > 0 && contextWidth > 0
      ? Math.min(contextWidth, measuredWidth)
      : contextWidth || measuredWidth;
  const isUntrustedExternalUri =
    props.uri !== null && props.environmentId == null && isExternalRemoteMediaUri(props.uri);
  const gatedExternal = isUntrustedExternalUri && approvedExternalUri !== props.uri;
  const svg = useAtomValue(
    props.format === "svg" && props.uri !== null && !gatedExternal
      ? svgDocumentAtom(
          JSON.stringify([
            props.environmentId ?? null,
            props.uri,
            isUntrustedExternalUri && approvedExternalUri === props.uri,
          ]),
        )
      : noSvgDocumentAtom,
  );
  const svgDocument = AsyncResult.isSuccess(svg) ? svg.value : null;
  // Keyed by source so a new source drops the previous image's decoded dimensions.
  const [decoded, setDecoded] = useState<{ sourceKey: string; size: ImageSize } | null>(null);
  const decodedSize =
    svgDocument?.size ?? (decoded?.sourceKey === props.sourceKey ? decoded.size : null);
  // A failure belongs to one URI; any URI change, including through null, retries.
  const [failure, setFailure] = useState({ uri: props.uri, failed: false });
  if (failure.uri !== props.uri) setFailure({ uri: props.uri, failed: false });

  const sourceSize = decodedSize ?? props.knownSize ?? null;
  const displaySize: MarkdownImageDisplaySize | null =
    sourceSize === null || availableWidth <= 0
      ? null
      : resolveMarkdownImageDisplaySize({
          sourceWidth: sourceSize.width,
          sourceHeight: sourceSize.height,
          availableWidth,
        });
  const failed =
    props.unavailable ||
    (props.uri !== null && failure.uri === props.uri && failure.failed) ||
    AsyncResult.isFailure(svg);
  const placeholderWidth: ViewStyle["width"] =
    availableWidth > 0 ? Math.min(availableWidth, MARKDOWN_IMAGE_MAX_WIDTH) : "100%";
  const frameStyle: ViewStyle = displaySize ?? { width: placeholderWidth, aspectRatio: 16 / 9 };

  const externalHost = gatedExternal && props.uri !== null ? externalMediaHost(props.uri) : "";
  const externalGateLabel = externalHost
    ? gt("Load external image from {host}", { host: externalHost })
    : gt("Load external image");

  return (
    <View
      onLayout={(event) => setMeasuredWidth(event.nativeEvent.layout.width)}
      style={{ alignSelf: "stretch", gap: 6 }}
    >
      {gatedExternal && props.uri !== null ? (
        <MediaActionsMenu media={mediaActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={externalGateLabel}
            onPress={() => setApprovedExternalUri(props.uri)}
            className="items-center justify-center rounded-[10px] bg-md-code-bg px-3 py-4"
            style={{ width: placeholderWidth }}
          >
            <Text className="text-center text-xs text-foreground-muted">{externalGateLabel}</Text>
          </Pressable>
        </MediaActionsMenu>
      ) : props.uri === null || failed ? (
        <MediaActionsMenu media={mediaActions}>
          <Pressable
            accessibilityRole="imagebutton"
            accessibilityLabel={props.alt ?? gt("Markdown image")}
            accessibilityHint={
              mediaActions.actions.length > 0 ? gt("Touch and hold for media actions") : undefined
            }
            className="items-center justify-center rounded-[10px] bg-md-code-bg"
            style={frameStyle}
          >
            {failed ? (
              <Text className="px-3 text-center text-xs text-foreground-muted">
                {props.unavailableDetail
                  ? gt("Image unavailable. {detail}", { detail: props.unavailableDetail })
                  : gt("Image unavailable")}
              </Text>
            ) : (
              <AppActivityIndicator />
            )}
          </Pressable>
        </MediaActionsMenu>
      ) : (
        <PresentationSource identifier={sourceIdentifier} style={{ alignSelf: "flex-start" }}>
          <MediaActionsMenu media={mediaActions}>
            <ZoomableImagePressable
              key={props.sourceKey}
              accessibilityRole="imagebutton"
              accessibilityLabel={props.alt ?? gt("Markdown image")}
              accessibilityHint={
                mediaActions.actions.length > 0 ? gt("Touch and hold for media actions") : undefined
              }
              onPress={() =>
                props.onPressPreview(
                  withGallery({
                    kind: "image",
                    uri: props.uri!,
                    name: props.actionsSource?.name ?? props.alt ?? gt("Image"),
                    sourceIdentifier,
                    actionsSource: props.actionsSource,
                  }),
                )
              }
              className="overflow-hidden rounded-[10px] bg-md-code-bg"
              style={{ alignSelf: "flex-start", ...frameStyle }}
            >
              {props.format === "svg" ? (
                <ThreadMarkdownSvg ast={svgDocument?.ast ?? null} />
              ) : (
                <ThreadMarkdownImageRequest
                  environmentId={props.environmentId ?? null}
                  uri={props.uri}
                  cacheKey={props.cacheKey}
                  onLoad={(size) =>
                    // Only the first decode counts: later loads report the bitmap
                    // downsampled for the current frame (969 vs 970 wide), so keeping
                    // them resizes the frame, which reloads the image, and so on.
                    setDecoded((current) =>
                      current?.sourceKey === props.sourceKey
                        ? current
                        : { sourceKey: props.sourceKey, size },
                    )
                  }
                  onError={() => setFailure({ uri: props.uri, failed: true })}
                />
              )}
            </ZoomableImagePressable>
          </MediaActionsMenu>
        </PresentationSource>
      )}
      {props.alt ? (
        <Text selectable className="text-xs text-foreground-muted">
          {props.alt}
        </Text>
      ) : null}
    </View>
  );
}

function ThreadMarkdownImageRequest(props: {
  readonly environmentId: EnvironmentId | null;
  readonly uri: string;
  readonly cacheKey: string | undefined;
  readonly onLoad: (sourceSize: ImageSize) => void;
  readonly onError: () => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const { uri: safeUri, error: gatewayError } = useGatewaySafeUri(
    props.environmentId,
    props.uri,
    props.cacheKey,
  );
  const onErrorEvent = useEffectEvent(props.onError);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies parent image component when redirect-safe gateway image download fails
  useEffect(() => {
    if (gatewayError !== null) onErrorEvent();
  }, [gatewayError]);

  return (
    <>
      {safeUri !== null ? (
        <Image
          source={{
            uri: safeUri,
            cacheKey: props.cacheKey,
          }}
          contentFit="contain"
          cachePolicy="memory-disk"
          accessible={false}
          onLoad={(event) => {
            setLoaded(true);
            props.onLoad(event.source);
          }}
          onError={props.onError}
          style={{ width: "100%", height: "100%", opacity: loaded ? 1 : 0 }}
        />
      ) : null}
      {loaded ? null : <ThreadMarkdownImageLoading />}
    </>
  );
}

function ThreadMarkdownImageLoading() {
  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]}
    >
      <Text className="text-xs text-foreground-muted">
        <T>Loading image…</T>
      </Text>
    </View>
  );
}

function ThreadMarkdownSvg(props: { readonly ast: JsxAST | null }) {
  return props.ast === null ? (
    <ThreadMarkdownImageLoading />
  ) : (
    <SvgAst ast={props.ast} override={{ width: "100%", height: "100%", accessible: false }} />
  );
}

export function ThreadMarkdownImage(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: Extract<
    AssetResource,
    { readonly _tag: "attachment" | "media-file" | "draft-workspace-file" | "tool-output-image" }
  >;
  readonly alt: string | null;
  readonly srcFragment?: string;
  readonly actionsSource?: MediaActionsSource;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const gt = useGT();
  const withGallery = useFilePreviewGallery();
  const workspaceMutationId = useContext(WorkspaceMutationIdContext);
  const assetUrl = useAssetUrlState(
    props.environmentId,
    props.resource,
    props.resource._tag === "media-file" ? workspaceMutationId : undefined,
  );
  const resourceKey =
    props.resource._tag === "attachment"
      ? `attachment:${props.resource.attachmentId}`
      : props.resource._tag === "tool-output-image"
        ? `tool-output:${props.resource.itemId}:${props.resource.index}`
        : `workspace:${props.resource.path}`;
  // The view keeps the first decoded size per key, so a file edited in place needs a
  // new key; a re-signed URL for the same revision must not get one.
  const sourceKey =
    assetUrl._tag === "Success" && assetUrl.fileRevision !== undefined
      ? `${resourceKey}@${assetUrl.fileRevision}`
      : resourceKey;

  return (
    <ThreadMarkdownImageView
      environmentId={props.environmentId}
      uri={assetUrl._tag === "Success" ? assetUrl.url + (props.srcFragment ?? "") : null}
      cacheKey={
        assetUrl._tag === "Success"
          ? assetImageCacheKey(props.environmentId, props.resource, assetUrl.fileRevision)
          : undefined
      }
      sourceKey={sourceKey}
      sourceIdentifier={filePreviewSourceIdentifier({
        kind: "image",
        environmentId: props.environmentId,
        resource: props.resource,
      })}
      unavailable={assetUrl._tag === "Failure"}
      unavailableDetail={
        assetUrl._tag === "Failure" && assetUrl.reason === "missing-file-access"
          ? gt("This connection cannot read host files. Pair again with a new link to view it.")
          : undefined
      }
      knownSize={assetUrl._tag === "Success" ? assetUrl.imageDimensions : undefined}
      format={
        (props.resource._tag === "media-file" || props.resource._tag === "draft-workspace-file") &&
        /\.svg$/i.test(props.resource.path)
          ? "svg"
          : undefined
      }
      alt={props.alt}
      actionsSource={props.actionsSource}
      onPressPreview={(source) => {
        const { uri: _uri, ...rest } = source as FilePreviewSource & { uri?: string };
        props.onPressPreview(
          withGallery({
            ...rest,
            gallery: undefined,
            environmentId: props.environmentId,
            resource: props.resource,
            ...(props.srcFragment === undefined ? {} : { srcFragment: props.srcFragment }),
          }),
        );
      }}
    />
  );
}

export function ThreadMarkdownImageUnavailable(props: { readonly alt: string | null }) {
  return (
    <ThreadMarkdownImageView
      uri={null}
      sourceKey="unavailable"
      unavailable
      alt={props.alt}
      onPressPreview={() => undefined}
    />
  );
}
