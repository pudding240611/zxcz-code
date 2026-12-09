import { quotaCheckedLabel } from "@t3tools/shared/usageLimitsCopy";
import { useMessages } from "gt-react";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatFullTimestamp } from "../../timestampFormat";

export function ProviderReportedCheck({
  checkedAt,
  multiple = false,
}: {
  readonly checkedAt: string;
  readonly multiple?: boolean;
}) {
  const m = useMessages();
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  return (
    <p className="text-xs text-muted-foreground">
      {quotaCheckedLabel(checkedAt, (value) => formatFullTimestamp(value, format), m, multiple)}
    </p>
  );
}
