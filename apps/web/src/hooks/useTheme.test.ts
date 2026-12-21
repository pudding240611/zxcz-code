import { describe, expect, it, vi } from "vite-plus/test";

vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { themeServerEnvironmentThemesAtom: Atom.make(null) } as never;
});
vi.mock(import("../themeBackground"), () => ({ applyThemeBackground: vi.fn() }) as never);
vi.mock(import("../themeCss"), () => ({ applyThemeCss: vi.fn() }) as never);

const STORAGE_KEY = "zxcz:theme";
const MODE_KEY = "zxcz:theme-appearance-mode";
const LEGACY_KEY = "zxcz:theme-follow-system";
const HALVES_KEY = "zxcz:theme-halves:v1";

function setup(
  options: {
    storage?: Record<string, string>;
    failingKey?: string;
    failPersistently?: boolean;
    failAtReads?: readonly number[];
    prefersDark?: boolean;
  } = {},
) {
  vi.resetModules();
  const storage = new Map(Object.entries(options.storage ?? {}));
  const frames: FrameRequestCallback[] = [];
  const classes = new Set<string>();
  const dataset: { themeId?: string } = {};
  let matchingReads = 0;
  const localStorage = {
    getItem(key: string) {
      if (key === options.failingKey) {
        matchingReads++;
        if (options.failPersistently || (options.failAtReads ?? [1]).includes(matchingReads)) {
          throw new Error("storage unavailable");
        }
      }
      return storage.get(key) ?? null;
    },
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const setDesktopTheme = vi.fn(async (_theme: string) => {});
  const browser = Object.assign(new EventTarget(), {
    localStorage,
    matchMedia: () => Object.assign(new EventTarget(), { matches: options.prefersDark ?? false }),
    desktopBridge: { setTheme: setDesktopTheme },
  });
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("window", browser);
  vi.stubGlobal("fetch", () => Promise.reject(new Error("test network disabled")));
  vi.stubGlobal("document", {
    documentElement: {
      dataset,
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        toggle: (name: string, force: boolean) =>
          force ? classes.add(name) : classes.delete(name),
      },
      style: { setProperty: vi.fn(), removeProperty: vi.fn() },
    },
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  return {
    classes,
    dataset,
    frames,
    errorLog,
    setDesktopTheme,
    storage,
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
      errorLog.mockRestore();
    },
    nextFrame() {
      for (const callback of frames.splice(0)) callback(0);
    },
  };
}

describe("theme startup reads", () => {
  it.each([
    { failingKey: STORAGE_KEY, storage: { [STORAGE_KEY]: "dark" }, prefersDark: false },
    { failingKey: MODE_KEY, storage: { [MODE_KEY]: "dark" }, prefersDark: false },
    {
      failingKey: LEGACY_KEY,
      storage: { [STORAGE_KEY]: "light", [LEGACY_KEY]: "true" },
      prefersDark: true,
    },
  ])("restores a dark appearance when reading $failingKey recovers", async (input) => {
    using browser = setup(input);
    const { getThemeSnapshot } = await import("./useTheme");
    expect(browser.classes.has("dark")).toBe(false);

    browser.nextFrame();

    expect(browser.classes.has("dark")).toBe(true);
    expect(getThemeSnapshot().resolvedTheme).toBe("dark");
    expect(browser.setDesktopTheme).toHaveBeenLastCalledWith(input.prefersDark ? "system" : "dark");
  });

  it("restores a saved dark half without changing the stored theme", async () => {
    using browser = setup({
      storage: { [MODE_KEY]: "dark", [HALVES_KEY]: '{"dark":"ember"}' },
      failingKey: HALVES_KEY,
    });
    const { getThemeSnapshot } = await import("./useTheme");
    expect(browser.dataset.themeId).toBeUndefined();

    browser.nextFrame();

    expect(browser.dataset.themeId).toBe("ember");
    expect(getThemeSnapshot().themeHalves?.dark).toBe("ember");
    expect(getThemeSnapshot().theme).toBe("system");
  });

  it("does not replace a newly applied mode when the retry also fails", async () => {
    using browser = setup({ failingKey: MODE_KEY, failAtReads: [1, 3] });
    const { setAppearanceMode } = await import("./useTheme");
    expect(setAppearanceMode("dark")).toBe(true);
    expect(browser.classes.has("dark")).toBe(true);

    browser.nextFrame();

    expect(browser.classes.has("dark")).toBe(true);
    expect(browser.setDesktopTheme).toHaveBeenLastCalledWith("dark");
  });

  it("preserves an active preview and restores the stored theme when it closes", async () => {
    using browser = setup({ storage: { [STORAGE_KEY]: "dark" }, failingKey: STORAGE_KEY });
    const { refreshTheme } = await import("./useTheme");
    browser.dataset.themeId = "__preview";

    browser.nextFrame();

    expect(browser.dataset.themeId).toBe("__preview");
    refreshTheme();
    expect(browser.dataset.themeId).toBeUndefined();
    expect(browser.classes.has("dark")).toBe(true);
  });

  it("keeps its fallback without repeatedly scheduling or logging while storage is blocked", async () => {
    using browser = setup({ failingKey: STORAGE_KEY, failPersistently: true });
    const { getThemeSnapshot } = await import("./useTheme");

    browser.nextFrame();

    expect(getThemeSnapshot().theme).toBe("system");
    expect(browser.frames).toHaveLength(0);
    expect(browser.errorLog).toHaveBeenCalledTimes(1);
  });

  it("does not retry missing settings", async () => {
    using browser = setup();
    await import("./useTheme");

    expect(browser.frames).toHaveLength(0);
  });

  it("migrates old-only t3code:* theme keys in place on startup", async () => {
    using browser = setup({
      storage: {
        "t3code:theme": "grove",
        "t3code:theme-appearance-mode": "dark",
        "t3code:theme-halves:v1": '{"dark":"ember"}',
      },
    });
    const { getThemeSnapshot } = await import("./useTheme");

    expect(getThemeSnapshot()).toMatchObject({
      theme: "grove",
      appearanceMode: "dark",
      resolvedTheme: "dark",
      themeHalves: { dark: "ember" },
    });
    expect(browser.storage.get(STORAGE_KEY)).toBe("grove");
    expect(browser.storage.get(MODE_KEY)).toBe("dark");
    expect(browser.storage.get(HALVES_KEY)).toBe('{"dark":"ember"}');
    expect(browser.storage.has("t3code:theme")).toBe(false);
    expect(browser.storage.has("t3code:theme-appearance-mode")).toBe(false);
    expect(browser.storage.has("t3code:theme-halves:v1")).toBe(false);
  });
});
