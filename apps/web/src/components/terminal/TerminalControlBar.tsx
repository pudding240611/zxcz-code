import { T } from "gt-react";
import { Button } from "~/components/ui/button";

export interface TerminalControlBarProps {
  readonly readOnlyMirror: boolean;
  readonly takingControl: boolean;
  readonly canTakeControl?: boolean;
  readonly onTakeControl: () => void;
}

export function TerminalControlBar({
  readOnlyMirror,
  takingControl,
  canTakeControl = true,
  onTakeControl,
}: TerminalControlBarProps) {
  if (!readOnlyMirror) return null;

  return (
    <div
      data-slot="terminal-control-bar"
      className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <span className="truncate">
        <T>Read-only mirror</T>
      </span>
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={takingControl || !canTakeControl}
        onClick={onTakeControl}
      >
        <T>Take control</T>
      </Button>
    </div>
  );
}
