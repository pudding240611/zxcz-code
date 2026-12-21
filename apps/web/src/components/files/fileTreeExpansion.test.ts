import { afterEach, expect, it, vi } from "vite-plus/test";

import { readExpandedDirectories, writeExpandedDirectories } from "./fileTreeExpansion";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps the 100 expanded folders nearest the root, so a remount does not list hundreds", () => {
  const deep = Array.from({ length: 150 }, (_, index) => `pkg/mod/d${index}/`);
  writeExpandedDirectories("env:/repo", [...deep, "pkg/mod/", "pkg/"]);
  const restored = readExpandedDirectories("env:/repo");
  expect(restored).toEqual(["pkg/", "pkg/mod/", ...deep.slice(0, 98)]);
});

it("migrates legacy dot-prefixed t3code.fileTreeExpandedDirectories in place", () => {
  const store = new Map<string, string>([
    [
      "t3code.fileTreeExpandedDirectories",
      JSON.stringify([{ root: "env:/legacy", paths: ["src/"] }]),
    ],
  ]);
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });

  expect(readExpandedDirectories("env:/legacy")).toEqual(["src/"]);
  expect(store.has("t3code.fileTreeExpandedDirectories")).toBe(false);
  expect(store.get("zxcz:file-tree-expanded-directories")).toBe(
    JSON.stringify([{ root: "env:/legacy", paths: ["src/"] }]),
  );
});
