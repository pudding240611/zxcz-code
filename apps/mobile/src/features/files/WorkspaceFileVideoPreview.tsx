import type { EnvironmentId } from "@t3tools/contracts";
import { View } from "react-native";

import { useBarOverlap, useUnadjustedBottomInset } from "../../components/ui/useBarInset";
import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import type { MediaVideoPreviewSource } from "../../lib/videoPreviewSource";

export function WorkspaceFileVideoPreview(props: {
  readonly name: string;
  readonly thumbnailKey: string;
  readonly uri: string | null;
  readonly environmentId?: EnvironmentId | null;
  readonly source: MediaVideoPreviewSource | null;
  readonly resolvePlaybackUri: () => Promise<string | null>;
}) {
  const uri = props.uri;
  const barOverlap = useBarOverlap();
  const bottomInset = useUnadjustedBottomInset();

  return (
    <View
      className="flex-1 items-center justify-center bg-sheet p-4"
      style={{ marginTop: barOverlap, paddingBottom: 16 + bottomInset }}
    >
      <MediaVideoPlayer
        uri={uri}
        environmentId={props.environmentId}
        resolvePlaybackUri={props.resolvePlaybackUri}
        name={props.name}
        thumbnailKey={props.thumbnailKey}
        fitToVideo
        actionsSource={props.source?.actionsSource}
      />
    </View>
  );
}
