import { BellIcon, BellOffIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { memo, useState } from "react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { IsoDateTime, type OrchestrationV2NeedsYouReason } from "@t3tools/contracts";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useThreadActions } from "../../hooks/useThreadActions";
import { useQuietThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { useSidebar } from "../ui/sidebar";
import { buildNeedsYouQueue, type NeedsYouQueueItem } from "./needsYou.logic";

const ONE_HOUR_MS = 60 * 60 * 1_000;

function reasonSummaryLabel(
  reason: OrchestrationV2NeedsYouReason,
  gt: ReturnType<typeof useGT>,
): string {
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

export const SidebarNeedsYouQueue = memo(function SidebarNeedsYouQueue() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const threads = useQuietThreadShells();
  const nowIso = useNowMinute();
  const { snoozeThread, unsnoozeThread } = useThreadActions();
  const [expanded, setExpanded] = useState(false);
  const [showSnoozed, setShowSnoozed] = useState(false);

  const queue = buildNeedsYouQueue(threads, Date.parse(nowIso));
  const totalCount = queue.active.length + queue.snoozed.length;
  if (totalCount === 0) return null;

  const visibleItems: ReadonlyArray<NeedsYouQueueItem> = showSnoozed
    ? [...queue.active, ...queue.snoozed]
    : queue.active;

  const openThread = (item: NeedsYouQueueItem) => {
    if (isMobile) setOpenMobile(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(item.environmentId, item.threadId)),
    });
  };

  const handleToggleSnooze = (item: NeedsYouQueueItem) => {
    const threadRef = { environmentId: item.environmentId, threadId: item.threadId };
    if (item.snoozed) {
      void unsnoozeThread(threadRef);
    } else {
      const snoozedUntil = IsoDateTime.make(new Date(Date.now() + ONE_HOUR_MS).toISOString());
      void snoozeThread(threadRef, snoozedUntil);
    }
  };

  return (
    <div
      data-testid="sidebar-needs-you-queue"
      className="mx-1 mb-1 rounded-md border border-border/70 bg-accent/30"
    >
      <div className="flex items-center justify-between gap-1 px-2 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="min-w-0 flex-1 justify-start"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
        >
          {expanded ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
          <span className="truncate">
            <T>Needs you</T>
          </span>
          <Badge variant="secondary" className="ml-auto">
            {queue.active.length}
          </Badge>
        </Button>
        {queue.snoozed.length > 0 ? (
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            onClick={() => {
              setExpanded(true);
              setShowSnoozed((prev) => !prev);
            }}
          >
            {showSnoozed
              ? gt("Hide snoozed")
              : gt("{count} snoozed", { count: queue.snoozed.length })}
          </Button>
        ) : null}
      </div>

      {expanded ? (
        <ul className="max-h-44 space-y-0.5 overflow-y-auto border-t border-border/60 p-1">
          {visibleItems.length === 0 ? (
            <li className="px-2 py-1 text-xs text-muted-foreground">
              <T>All items snoozed</T>
            </li>
          ) : (
            visibleItems.map((item) => {
              const primaryReason = item.reasons[0];
              const snoozeBlockedByApproval =
                !item.snoozed && item.reasons.includes("pending_approval");
              return (
                <li
                  key={`${item.environmentId}:${item.threadId}`}
                  className="flex items-center gap-1 rounded px-1.5 py-1 text-xs hover:bg-accent"
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left"
                    onClick={() => openThread(item)}
                  >
                    <span className="truncate font-medium">{item.title}</span>
                  </button>
                  {primaryReason !== undefined ? (
                    <Badge variant="outline" className="shrink-0">
                      {reasonSummaryLabel(primaryReason, gt)}
                    </Badge>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={snoozeBlockedByApproval}
                    aria-label={
                      item.snoozed
                        ? gt("Unsnooze thread")
                        : snoozeBlockedByApproval
                          ? gt("Pending approvals cannot be snoozed")
                          : gt("Snooze thread for 1 hour")
                    }
                    onClick={() => handleToggleSnooze(item)}
                  >
                    {item.snoozed ? (
                      <BellIcon className="size-3" />
                    ) : (
                      <BellOffIcon className="size-3" />
                    )}
                  </Button>
                </li>
              );
            })
          )}
        </ul>
      ) : null}
    </div>
  );
});
