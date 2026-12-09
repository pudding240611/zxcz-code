import type { HostBadge } from "@t3tools/shared/favicon";

import { cn } from "../../lib/utils";

const HOST_BADGE_TONE_CLASSES = [
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300",
  "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
  "bg-orange-500/15 text-orange-700 dark:text-orange-300",
] as const;

export function HostBadgeIcon({
  badge,
  className,
}: {
  badge: HostBadge;
  className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      data-host-badge={badge.hostname}
      data-letter={badge.letter}
      className={cn(
        "inline-flex items-center justify-center rounded-sm text-3xs font-semibold leading-none before:content-[attr(data-letter)]",
        HOST_BADGE_TONE_CLASSES[badge.tone],
        className,
      )}
    />
  );
}
