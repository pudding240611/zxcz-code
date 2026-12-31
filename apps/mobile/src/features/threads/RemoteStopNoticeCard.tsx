import {
  presentUnconfirmedRemoteStop,
  type RemoteStopStatusLike,
} from "@t3tools/client-runtime/state/thread-execution";
import type { ThreadId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export function RemoteStopNoticeCard(props: {
  readonly threadId: ThreadId;
  readonly status: RemoteStopStatusLike | null | undefined;
  readonly writerLockHolderTitle?: string | null;
  readonly canRetry: boolean;
  readonly retrying: boolean;
  readonly onRetry: () => void;
}) {
  const messages = useMessages();
  const presentation = presentUnconfirmedRemoteStop(
    {
      threadId: props.threadId,
      status: props.status,
      writerLockHolderTitle: props.writerLockHolderTitle,
    },
    messages,
  );
  if (presentation === null) return null;

  return (
    <View
      accessibilityRole="alert"
      className="mx-3 mb-2 flex-row gap-2 rounded-xl border border-warning-foreground/25 bg-screen p-3"
    >
      <View className="pt-0.5">
        <SymbolView
          name="exclamationmark.triangle"
          size={16}
          tintColorClassName="accent-warning-foreground"
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <Text className="text-sm font-zxcz-medium text-foreground">{presentation.title}</Text>
        <Text className="text-sm text-foreground-muted">{presentation.summary}</Text>
        {presentation.detail !== null ? (
          <Text className="text-xs text-foreground-muted">{presentation.detail}</Text>
        ) : null}
        {props.canRetry ? (
          <View className="-mb-3 -mt-2 flex-row flex-wrap gap-x-4">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: props.retrying }}
              disabled={props.retrying}
              hitSlop={{ left: 8, right: 8 }}
              onPress={props.onRetry}
              className="min-h-11 justify-center active:opacity-70"
            >
              <Text
                className={
                  props.retrying
                    ? "text-sm font-zxcz-medium text-foreground-muted"
                    : "text-sm font-zxcz-medium text-primary"
                }
              >
                {props.retrying ? presentation.retryingLabel : presentation.retryLabel}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    </View>
  );
}
