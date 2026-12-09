import type { ServerProviderUsageEstimate } from "@t3tools/contracts";
import {
  localUsageEstimateDetails,
  localUsageEstimateTitle,
} from "@t3tools/shared/usageLimitsCopy";
import { useMessages } from "gt-react";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatFullTimestamp } from "../../timestampFormat";

export function LocalUsageEstimate({
  estimate,
  showTitle = true,
}: {
  readonly estimate: ServerProviderUsageEstimate;
  readonly showTitle?: boolean;
}) {
  const m = useMessages();
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  const { percent, summary, range, observation, reset, counters } = localUsageEstimateDetails(
    estimate,
    (value) => formatFullTimestamp(value, format),
    m,
  );
  return (
    <div className="space-y-1.5 break-words text-xs text-muted-foreground">
      {showTitle ? (
        <p className="font-medium text-foreground">{localUsageEstimateTitle(m)}</p>
      ) : null}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="font-medium text-foreground">{summary}</span>
        {estimate.modelFamily ? <span>{estimate.modelFamily}</span> : null}
      </div>
      {percent === undefined ? null : (
        <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary/60" style={{ width: `${percent}%` }} />
        </div>
      )}
      {range ? <p>{range}</p> : null}
      {observation ? <p>{observation}</p> : null}
      {counters ? <p>{counters}</p> : null}
      <p>{reset}</p>
    </div>
  );
}
