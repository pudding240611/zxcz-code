import { useGT } from "gt-react-native";
import { createContext, useContext, useState } from "react";
import { Pressable } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import { useAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import {
  mediaVideoPreviewUri,
  mediaVideoThumbnailKey,
  type MediaVideoPreviewSource,
} from "../../lib/videoPreviewSource";
import { isExternalRemoteMediaUri } from "./ThreadMarkdownImage";

export const ThreadMediaVisibleContext = createContext(false);
/** Asks the feed to keep this row out of list recycling while its media holds playback state. */
export const ThreadMediaRetainContext = createContext<(retained: boolean) => void>(() => {});

export function ThreadMarkdownVideo(props: {
  readonly source: MediaVideoPreviewSource;
  /** Keeps the player and its poster across source changes that show the same video. */
  readonly thumbnailKey?: string;
  readonly thumbnailVisible?: boolean;
  readonly onPlaybackStart?: () => void;
  readonly borderRadius?: number;
}) {
  const gt = useGT();
  const { source } = props;
  const [approvedExternalUri, setApprovedExternalUri] = useState<string | null>(null);
  const feedVisible = useContext(ThreadMediaVisibleContext);
  const visible = props.thumbnailVisible ?? feedVisible;
  const thumbnailKey = props.thumbnailKey ?? mediaVideoThumbnailKey(source);
  const asset = useAssetUrlState(
    "environmentId" in source ? source.environmentId : null,
    "resource" in source ? source.resource : null,
  );
  const refreshAssetUrl = useRefreshAssetUrl(
    "environmentId" in source ? source.environmentId : null,
    "resource" in source ? source.resource : null,
  );
  const uri = mediaVideoPreviewUri(source, asset._tag === "Success" ? asset.url : null);
  const gatedExternal =
    !("resource" in source) && isExternalRemoteMediaUri(uri) && approvedExternalUri !== uri;
  if (gatedExternal && uri !== null) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Load external video")}
        onPress={() => setApprovedExternalUri(uri)}
        className="items-center justify-center rounded-[10px] bg-md-code-bg px-3 py-4"
      >
        <Text className="text-xs text-foreground-muted">{gt("Load external video")}</Text>
      </Pressable>
    );
  }
  return (
    <MediaVideoPlayer
      key={thumbnailKey}
      uri={uri}
      environmentId={"environmentId" in source ? source.environmentId : null}
      resolvePlaybackUri={
        "resource" in source
          ? async () => mediaVideoPreviewUri(source, await refreshAssetUrl())
          : undefined
      }
      name={source.name}
      thumbnailKey={thumbnailKey}
      thumbnailVisible={visible}
      visible={visible}
      onPlaybackStart={props.onPlaybackStart}
      unavailable={"resource" in source && asset._tag === "Failure"}
      unavailableDetail={
        asset._tag === "Failure" && asset.reason === "missing-file-access"
          ? gt("This connection cannot read host files. Pair again with a new link to view it.")
          : undefined
      }
      actionsSource={source.actionsSource}
      borderRadius={props.borderRadius}
    />
  );
}
