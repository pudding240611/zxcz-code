import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import { TerminalControlBar } from "./TerminalControlBar";

describe("TerminalControlBar", () => {
  it("renders nothing when this client owns control", async () => {
    await using screen = await render(
      <TerminalControlBar readOnlyMirror={false} takingControl={false} onTakeControl={vi.fn()} />,
    );
    expect(screen.container.querySelector("[data-slot='terminal-control-bar']")).toBeNull();
  });

  it("renders restrained read-only mirror bar and triggers take control", async () => {
    const onTakeControl = vi.fn();
    await using screen = await render(
      <TerminalControlBar
        readOnlyMirror={true}
        takingControl={false}
        onTakeControl={onTakeControl}
      />,
    );

    const bar = screen.container.querySelector("[data-slot='terminal-control-bar']");
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain("Read-only mirror");

    const button = screen.container.querySelector("button");
    expect(button?.textContent).toContain("Take control");
    button?.click();
    expect(onTakeControl).toHaveBeenCalledTimes(1);
  });

  it("disables Take control while claim is in flight", async () => {
    const onTakeControl = vi.fn();
    await using screen = await render(
      <TerminalControlBar
        readOnlyMirror={true}
        takingControl={true}
        onTakeControl={onTakeControl}
      />,
    );

    const button = screen.container.querySelector("button");
    expect(button?.disabled).toBe(true);
  });

  it("disables Take control when permission is not granted", async () => {
    await using screen = await render(
      <TerminalControlBar
        readOnlyMirror={true}
        takingControl={false}
        canTakeControl={false}
        onTakeControl={vi.fn()}
      />,
    );

    const button = screen.container.querySelector("button");
    expect(button?.disabled).toBe(true);
  });
});
