import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "./useResizableWidth";

const STORAGE_KEY = "test:responsive-panel-width";

function Panel({
  defaultWidth,
  storageKey = STORAGE_KEY,
  legacyStorageKeys,
}: {
  defaultWidth: number;
  storageKey?: string;
  legacyStorageKeys?: ReadonlyArray<string>;
}) {
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey,
    legacyStorageKeys,
    defaultWidth,
    minWidth: 160,
    maxWidth: 560,
    edge: "left",
  });
  return (
    <>
      <button onClick={() => setWidth(350)}>{width}</button>
      <div role="separator" style={{ width: 8, height: 40 }} {...handlers} />
    </>
  );
}

describe("useResizableWidth", () => {
  it("follows a responsive default until the user saves a width", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<Panel defaultWidth={320} />, { router: false });
      expect(screen.container.textContent).toBe("320");
      await screen.rerender(<Panel defaultWidth={200} />);
      expect(screen.container.textContent).toBe("200");

      await act(() => screen.container.querySelector("button")!.click());
      await screen.rerender(<Panel defaultWidth={180} />);
      expect(screen.container.textContent).toBe("350");

      await screen.unmount();
      await using restored = await render(<Panel defaultWidth={200} />, { router: false });
      expect(restored.container.textContent).toBe("350");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });

  it("keeps the default responsive after a stationary click and persists an actual drag", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<Panel defaultWidth={240} />, { router: false });
      await screen.getByRole("separator").click();
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
      await screen.rerender(<Panel defaultWidth={256} />);
      expect(screen.container.textContent).toBe("256");

      const handle = screen.container.querySelector<HTMLElement>('[role="separator"]')!;
      // Synthetic drag events have no active browser pointer to capture.
      using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
      });
      await screen.rerender(<Panel defaultWidth={280} />);
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 500 }));
      });
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
      expect(screen.container.style.getPropertyValue(RESIZABLE_WIDTH_PROPERTY)).toBe("280px");

      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 450 }));
      });
      expect(localStorage.getItem(STORAGE_KEY)).toBe("330");
      await screen.rerender(<Panel defaultWidth={200} />);
      expect(screen.container.textContent).toBe("330");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });

  it("migrates parameterized widthStorageKey and explicit legacyStorageKeys in place", async () => {
    const newParamKey = "zxcz:preview-panel-width:env-1:thread-1";
    const legacyParamKey = "t3code:preview-panel-width:env-1:thread-1";
    const newDotKey = "zxcz:file-explorer-width";
    const legacyDotKey = "t3code.fileExplorerWidth";
    localStorage.removeItem(newParamKey);
    localStorage.setItem(legacyParamKey, "420");
    localStorage.removeItem(newDotKey);
    localStorage.setItem(legacyDotKey, "310");
    try {
      await using paramScreen = await render(
        <Panel defaultWidth={240} storageKey={newParamKey} />,
        { router: false },
      );
      expect(paramScreen.container.textContent).toBe("420");
      expect(localStorage.getItem(newParamKey)).toBe("420");
      expect(localStorage.getItem(legacyParamKey)).toBeNull();

      await using dotScreen = await render(
        <Panel defaultWidth={240} storageKey={newDotKey} legacyStorageKeys={[legacyDotKey]} />,
        { router: false },
      );
      expect(dotScreen.container.textContent).toBe("310");
      expect(localStorage.getItem(newDotKey)).toBe("310");
      expect(localStorage.getItem(legacyDotKey)).toBeNull();
    } finally {
      localStorage.removeItem(newParamKey);
      localStorage.removeItem(legacyParamKey);
      localStorage.removeItem(newDotKey);
      localStorage.removeItem(legacyDotKey);
    }
  });
});
