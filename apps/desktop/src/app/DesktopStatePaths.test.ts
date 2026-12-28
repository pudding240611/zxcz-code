// @effect-diagnostics nodeBuiltinImport:off -- Uses POSIX path joining to test pure desktop path resolution.
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { resolveDesktopBaseDir } from "./DesktopStatePaths.ts";

describe("DesktopStatePaths", () => {
  const homeDirectory = "/home/user";
  const joinPath = NodePath.posix.join;

  it.each([
    { label: "fresh install defaults to ~/.zxcz", existing: [], expected: "/home/user/.zxcz" },
    {
      label: "legacy-only ~/.t3 still defaults to ~/.zxcz",
      existing: ["/home/user/.t3"],
      expected: "/home/user/.zxcz",
    },
    {
      label: "existing ~/.zxcz uses ~/.zxcz",
      existing: ["/home/user/.zxcz"],
      expected: "/home/user/.zxcz",
    },
    {
      label: "both exist uses ~/.zxcz",
      existing: ["/home/user/.zxcz", "/home/user/.t3"],
      expected: "/home/user/.zxcz",
    },
  ])("$label", ({ existing, expected }) => {
    const present = new Set(existing);
    assert.equal(
      resolveDesktopBaseDir({
        homeDirectory,
        joinPath,
        t3Home: Option.none(),
        pathExists: (candidate) => present.has(candidate),
      }),
      expected,
    );
  });

  it("honors explicit t3Home over default resolution and treats blank values as unset", () => {
    const present = new Set(["/home/user/.t3"]);
    assert.equal(
      resolveDesktopBaseDir({
        homeDirectory,
        joinPath,
        t3Home: Option.some(" /custom/home "),
        pathExists: (candidate) => present.has(candidate),
      }),
      "/custom/home",
    );
    assert.equal(
      resolveDesktopBaseDir({
        homeDirectory,
        joinPath,
        t3Home: Option.some("   "),
        pathExists: (candidate) => present.has(candidate),
      }),
      "/home/user/.zxcz",
    );
  });
});
