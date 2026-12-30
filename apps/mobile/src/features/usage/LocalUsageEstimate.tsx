import type { ServerProviderUsageEstimate } from "@t3tools/contracts";
import {
  localUsageEstimateDetails,
  localUsageEstimateTitle,
} from "@t3tools/shared/usageLimitsCopy";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { formatMessageTimestamp } from "../threads/messageTimestamp";

export function LocalUsageEstimate({
  estimate,
  now,
  showTitle = true,
}: {
  readonly estimate: ServerProviderUsageEstimate;
  readonly now: number;
  readonly showTitle?: boolean;
}) {
  const m = useMessages();
  const { percent, summary, range, observation, reset, counters } = localUsageEstimateDetails(
    estimate,
    (value) => formatMessageTimestamp(value, now),
    m,
  );
  return (
    <View className="gap-1.5">
      {showTitle ? (
        <Text className="text-sm font-zxcz-medium text-foreground">
          {localUsageEstimateTitle(m)}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <Text className="text-sm font-zxcz-medium text-foreground">{summary}</Text>
        {estimate.modelFamily ? (
          <Text className="shrink text-xs text-foreground-muted">{estimate.modelFamily}</Text>
        ) : null}
      </View>
      {percent === undefined ? null : (
        <View className="h-1.5 overflow-hidden rounded-full bg-subtle">
          <View className="h-full rounded-full bg-primary/60" style={{ width: `${percent}%` }} />
        </View>
      )}
      {range ? <Text className="text-xs text-foreground-muted">{range}</Text> : null}
      {observation ? <Text className="text-xs text-foreground-muted">{observation}</Text> : null}
      {counters ? <Text className="text-xs text-foreground-muted">{counters}</Text> : null}
      <Text className="text-xs text-foreground-muted">{reset}</Text>
    </View>
  );
}
