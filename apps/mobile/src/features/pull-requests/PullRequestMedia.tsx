import { useAtomValue } from "@effect/atom-react";
import { mediaReferenceFileName } from "@t3tools/client-runtime/media-reference";
import { makePullRequestMediaKindAtom } from "@t3tools/client-runtime/pull-request-markdown";
import { fetch } from "expo/fetch";
import { useGT } from "gt-react-native";
import { createContext, useContext, useState } from "react";
import {
  pullRequestMediaSource,
  pullRequestImageSource,
  type PullRequestMediaLocation,
} from "./pullRequestMediaSource";
import { useFilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { videoMimeType } from "@t3tools/shared/video";
import { Pressable, View } from "react-native";
import { Image } from "expo-image";
import { AppText } from "../../components/ui/AppText";
import { useAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { useGatewaySafeUri } from "../../lib/gatewayCachedAsset";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import { VideoAttachmentTile } from "../../components/VideoAttachmentTile";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { isExternalRemoteMediaUri, ThreadMarkdownImageView } from "../threads/ThreadMarkdownImage";
import {
  FilePreviewModal,
  type FilePreviewSource,
  type FilePreviewItem,
} from "../../components/ui/FilePreviewModal";

export const PullRequestMediaVisibleContext = createContext(true);

export const PullRequestMediaContext = createContext<PullRequestMediaLocation | null>(null);

const pullRequestMediaKind = makePullRequestMediaKindAtom(fetch);

export function usePullRequestMediaUrl(url: string) {
  const context = useContext(PullRequestMediaContext);
  const source = pullRequestMediaSource(url, context);
  const resource = "resource" in source ? (source.resource ?? null) : null;
  const asset = useAssetUrlState(context?.environmentId ?? null, resource);
  const refresh = useRefreshAssetUrl(context?.environmentId ?? null, resource);
  return {
    uri: asset._tag === "Success" ? asset.url : resource ? null : url,
    // Only trusted environment asset URLs may receive that environment's gateway headers.
    trustedEnvironmentId: resource !== null ? (context?.environmentId ?? null) : null,
    cacheKey: context && resource ? assetImageCacheKey(context.environmentId, resource) : undefined,
    unavailable: resource !== null && asset._tag === "Failure",
    source,
    resolvePlaybackUri: resource ? async () => (await refresh()) ?? null : undefined,
  };
}

export function PullRequestMedia(props: {
  readonly url: string;
  readonly kind: "image" | "video" | "unknown";
  readonly caption?: string;
  readonly compact?: boolean;
}) {
  const media = usePullRequestMediaUrl(props.url);
  const gt = useGT();
  const visible = useContext(PullRequestMediaVisibleContext);
  const context = useContext(PullRequestMediaContext);
  const withGallery = useFilePreviewGallery();
  const [image, setImage] = useState<FilePreviewSource | null>(null);
  const [video, setVideo] = useState<VideoPreviewSource | null>(null);
  const [knownKind, setKnownKind] = useState<"image" | "video" | null>(null);
  const kind = props.kind === "unknown" ? knownKind : props.kind;
  const isUntrustedExternal =
    media.trustedEnvironmentId === null && isExternalRemoteMediaUri(media.uri);
  const detected = useAtomValue(
    pullRequestMediaKind(kind === null && !isUntrustedExternal ? media.uri : null),
  );
  const detectedKind = detected._tag === "Success" ? detected.value : null;
  if (kind === null && detectedKind !== null) setKnownKind(detectedKind);
  const name =
    props.caption || mediaReferenceFileName({ kind: "url", url: props.url }) || gt("Attachment");
  const [approvedExternal, setApprovedExternal] = useState(false);
  const gatedExternalVideo =
    kind === "video" && isUntrustedExternal && !approvedExternal && media.uri !== null;
  const { uri: safeCompactThumbnailUri } = useGatewaySafeUri(
    media.trustedEnvironmentId,
    kind === "video" && props.compact && visible && !gatedExternalVideo ? media.uri : null,
  );
  if (kind === null) {
    return (
      <Pressable
        accessibilityRole="link"
        onPress={() => void tryOpenWebLink(props.url, "pull-request")}
      >
        <AppText numberOfLines={1} className="text-accent">
          {name}
        </AppText>
      </Pressable>
    );
  }
  if (kind === "image" && props.compact) {
    const source = { ...pullRequestImageSource(props.url, context), name };
    return (
      <PullRequestImageAttachment
        url={props.url}
        caption={name}
        source={source}
        gallery={[source]}
      />
    );
  }
  if (kind === "image")
    return (
      <>
        <ThreadMarkdownImageView
          environmentId={media.trustedEnvironmentId}
          uri={media.uri}
          sourceKey={props.url}
          cacheKey={media.cacheKey}
          unavailable={media.unavailable}
          alt={name}
          onPressPreview={(source) =>
            setImage(
              withGallery({
                ...pullRequestImageSource(props.url, context),
                name,
                sourceIdentifier: source.sourceIdentifier,
              }),
            )
          }
        />
        <FilePreviewModal source={image} onRequestClose={() => setImage(null)} />
      </>
    );
  if (gatedExternalVideo) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Load external video")}
        onPress={() => setApprovedExternal(true)}
        className="items-center justify-center rounded-2xl border border-border-subtle bg-grouped-card px-3 py-4"
      >
        <AppText className="text-xs text-foreground-muted">{gt("Load external video")}</AppText>
      </Pressable>
    );
  }
  return (
    <View style={props.compact ? { width: 176 } : undefined}>
      {props.compact ? (
        <VideoAttachmentTile
          name={name}
          sourceIdentifier={props.url}
          thumbnailSource={visible ? safeCompactThumbnailUri : null}
          style={{ width: 176, height: 112, borderRadius: 16 }}
          onPress={() =>
            setVideo({
              type: "media",
              ...media.source,
              name,
              mimeType:
                videoMimeType({ name: props.url.split(/[?#]/)[0] ?? props.url, mimeType: "" }) ??
                "video/mp4",
            })
          }
        />
      ) : (
        <MediaVideoPlayer
          uri={media.uri}
          environmentId={media.trustedEnvironmentId}
          unavailable={media.unavailable}
          name={name}
          thumbnailKey={props.url}
          thumbnailVisible={visible}
          visible={visible}
          resolvePlaybackUri={media.resolvePlaybackUri}
        />
      )}
      <VideoPreviewModal source={video} onRequestClose={() => setVideo(null)} />
    </View>
  );
}

export function PullRequestImageAttachment(props: {
  readonly url: string;
  readonly caption: string;
  readonly source: FilePreviewItem;
  readonly gallery: readonly FilePreviewItem[];
}) {
  const media = usePullRequestMediaUrl(props.url);
  const gt = useGT();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const [approvedExternal, setApprovedExternal] = useState(false);
  const gatedExternal =
    media.trustedEnvironmentId === null && isExternalRemoteMediaUri(media.uri) && !approvedExternal;
  const { uri: safeMediaUri } = useGatewaySafeUri(
    media.trustedEnvironmentId,
    gatedExternal ? null : media.uri,
    media.cacheKey,
  );

  return (
    <>
      <Pressable
        accessibilityRole={gatedExternal ? "button" : "imagebutton"}
        accessibilityLabel={
          gatedExternal
            ? gt("Load external image")
            : gt("View attachment: {caption}", { caption: props.caption })
        }
        onPress={() => {
          if (gatedExternal) {
            setApprovedExternal(true);
            return;
          }
          setPreview({ ...props.source, gallery: props.gallery });
        }}
        className="gap-2 active:opacity-70"
        style={{ width: 176 }}
      >
        <View className="overflow-hidden rounded-2xl border border-border-subtle bg-grouped-card">
          {gatedExternal ? (
            <View style={{ width: 174, height: 112 }} className="items-center justify-center px-2">
              <AppText className="text-center text-xs text-foreground-muted">
                {gt("Load external image")}
              </AppText>
            </View>
          ) : (
            <Image
              source={safeMediaUri ? { uri: safeMediaUri, cacheKey: media.cacheKey } : null}
              style={{ width: 174, height: 112 }}
              contentFit="contain"
              cachePolicy="memory-disk"
            />
          )}
        </View>
        <AppText numberOfLines={1} className="text-xs text-foreground-muted">
          {props.caption}
        </AppText>
      </Pressable>
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </>
  );
}
