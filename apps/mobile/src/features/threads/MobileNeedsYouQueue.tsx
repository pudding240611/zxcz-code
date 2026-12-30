import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  buildNeedsYouQueue,
  type NeedsYouQueueItem,
} from "@t3tools/client-runtime/state/thread-requests";
import type { OrchestrationV2NeedsYouReason } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

function reasonLabel(reason: OrchestrationV2NeedsYouReason, gt: ReturnType<typeof useGT>): string {
  switch (reason) {
    case "pending_approval":
      return gt("Approval", { $context: "needs_you queue badge for pending approval" });
    case "pending_user_input":
      return gt("Input", { $context: "needs_you queue badge for pending user input" });
    case "stalled_escalation":
      return gt("Stalled", { $context: "needs_you queue badge for stalled run escalation" });
    case "human_blocked":
      return gt("Blocked", { $context: "needs_you queue badge for human intervention needed" });
  }
}

const ONE_HOUR_MS = 60 * 60 * 1_000;

export function MobileNeedsYouQueue(props: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly nowMs: number;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onSnoozeThread?: (
    thread: EnvironmentThreadShell,
    snoozedUntil: string,
  ) => Promise<boolean>;
  readonly onUnsnoozeThread?: (thread: EnvironmentThreadShell) => Promise<boolean>;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [showSnoozed, setShowSnoozed] = useState(false);

  const queue = buildNeedsYouQueue(props.threads, props.nowMs);
  const totalCount = queue.active.length + queue.snoozed.length;
  if (totalCount === 0) return null;

  const visibleItems: ReadonlyArray<NeedsYouQueueItem> = showSnoozed
    ? [...queue.active, ...queue.snoozed]
    : queue.active;

  const threadByKey = new Map(
    props.threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]),
  );

  return (
    <View
      testID="mobile-needs-you-queue"
      className="mx-3 mb-2 rounded-xl border border-border/70 bg-card/80 px-3 py-2"
    >
      <View className="flex-row items-center justify-between gap-2">
        <Pressable
          accessibilityRole="button"
          onPress={() => setExpanded((prev) => !prev)}
          className="flex-1 flex-row items-center gap-2 py-0.5"
        >
          <Text className="text-xs font-semibold text-foreground">{gt("Needs you")}</Text>
          <View className="rounded-full bg-secondary px-2 py-0.5">
            <Text className="text-[11px] font-medium text-secondary-foreground">
              {queue.active.length}
            </Text>
          </View>
        </Pressable>
        {queue.snoozed.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setExpanded(true);
              setShowSnoozed((prev) => !prev);
            }}
            className="px-1.5 py-0.5"
          >
            <Text className="text-xs text-muted-foreground">
              {showSnoozed
                ? gt("Hide snoozed")
                : gt("{count} snoozed", { count: queue.snoozed.length })}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {expanded ? (
        <View className="mt-1.5 gap-1 border-t border-border/60 pt-1.5">
          {visibleItems.length === 0 ? (
            <Text className="py-1 text-xs text-muted-foreground">{gt("All items snoozed")}</Text>
          ) : (
            visibleItems.map((item) => {
              const key = `${item.environmentId}:${item.threadId}`;
              const thread = threadByKey.get(key);
              const primaryReason = item.reasons[0];
              const snoozeBlockedByApproval =
                !item.snoozed && item.reasons.includes("pending_approval");
              return (
                <View
                  key={key}
                  className="flex-row items-center justify-between gap-2 rounded-lg px-1.5 py-1.5"
                >
                  <Pressable
                    accessibilityRole="button"
                    disabled={thread === undefined}
                    onPress={() => {
                      if (thread !== undefined) props.onSelectThread(thread);
                    }}
                    className="flex-1 flex-row items-center gap-2"
                  >
                    <Text numberOfLines={1} className="flex-1 text-xs font-medium text-foreground">
                      {item.title}
                    </Text>
                    {primaryReason !== undefined ? (
                      <View className="rounded border border-border px-1.5 py-0.5">
                        <Text className="text-[10px] text-muted-foreground">
                          {reasonLabel(primaryReason, gt)}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                  {thread !== undefined &&
                  (item.snoozed ? props.onUnsnoozeThread : props.onSnoozeThread) !== undefined ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={snoozeBlockedByApproval}
                      onPress={() => {
                        if (item.snoozed) {
                          void props.onUnsnoozeThread?.(thread);
                        } else {
                          const until = new Date(props.nowMs + ONE_HOUR_MS).toISOString();
                          void props.onSnoozeThread?.(thread, until);
                        }
                      }}
                      className="rounded border border-border/70 px-1.5 py-0.5"
                      style={{ opacity: snoozeBlockedByApproval ? 0.4 : 1 }}
                    >
                      <Text className="text-[10px] text-muted-foreground">
                        {item.snoozed ? gt("Unsnooze") : gt("Snooze")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      ) : null}
    </View>
  );
}
