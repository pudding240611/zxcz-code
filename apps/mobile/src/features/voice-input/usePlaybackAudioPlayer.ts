import type { EnvironmentId } from "@t3tools/contracts";
import { useReleasingSharedObjectWithLifecycle } from "expo";
import { createAudioPlayer } from "expo-audio";
import { disposeAudioPlayer } from "../../lib/audioSession";
import { useGatewaySafeUri } from "../../lib/gatewayCachedAsset";

export function usePlaybackAudioPlayer(uri: string | null, environmentId?: EnvironmentId | null) {
  // Download gateway-authenticated audio via redirect:"manual" Fetch so Android/iOS native
  // audio loaders never receive CF-Access-Client-Secret and can never forward it on redirects.
  const { uri: safeUri } = useGatewaySafeUri(environmentId, uri);
  // Keep the native ref alive until any pending activation and release finish.
  return useReleasingSharedObjectWithLifecycle(
    {
      factory: () => createAudioPlayer(safeUri, { updateInterval: 500 }),
      release: disposeAudioPlayer,
    },
    [safeUri],
  );
}
