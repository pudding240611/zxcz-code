// @effect-diagnostics nodeBuiltinImport:off -- standalone Node tooling runs without an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { cleanWorktreeCaches, isLinkedGitWorktree } from "./clean-worktree-caches.ts";

function withTempWorkspace(run: (dir: string) => void) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-clean-caches-"));
  try {
    run(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function seedCheckout(root: string, kind: "main" | "worktree") {
  if (kind === "main") {
    NodeFS.mkdirSync(NodePath.join(root, ".git"), { recursive: true });
  } else {
    NodeFS.writeFileSync(NodePath.join(root, ".git"), "gitdir: /main/.git/worktrees/wt\n");
  }
  const nowMs = 10_000_000;
  const oldSec = (nowMs - 30 * 60 * 1_000) / 1000;
  const liveHash = "a".repeat(40);
  const orphanHash = "b".repeat(40);

  for (const relative of [
    "node_modules/.pnpm/pkg/index.js",
    "node_modules/.vite/deps.js",
    "node_modules/.vitest-cache/_manifest-t3.json",
    `node_modules/.vitest-cache/${liveHash}`,
    `node_modules/.vitest-cache/${orphanHash}`,
    ".turbo/cache.json",
    "apps/web/dist/index.html",
    "packages/shared/dist/index.js",
    "src/index.ts",
  ]) {
    const filePath = NodePath.join(root, relative);
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
    if (relative.endsWith("_manifest-t3.json")) {
      NodeFS.writeFileSync(
        filePath,
        JSON.stringify({ modules: { ssr: { "/repo/a.ts": liveHash } } }),
      );
    } else {
      NodeFS.writeFileSync(filePath, `data:${relative}`);
    }
  }
  NodeFS.utimesSync(NodePath.join(root, "node_modules/.vitest-cache", orphanHash), oldSec, oldSec);
  return { liveHash, orphanHash, nowMs };
}

it("removes full build and test caches in linked worktrees while preserving pnpm deps and source", () =>
  withTempWorkspace((tmp) => {
    const main = NodePath.join(tmp, "main");
    const worktree = NodePath.join(tmp, "wt");
    NodeFS.mkdirSync(main);
    NodeFS.mkdirSync(worktree);
    seedCheckout(worktree, "worktree");
    expect(isLinkedGitWorktree(worktree)).toBe(true);

    const result = cleanWorktreeCaches({ worktree, projectRoot: main });
    expect(result.mode).toBe("full");
    expect(result.removedBytes).toBeGreaterThan(0);
    expect(result.removedPaths).toEqual(
      expect.arrayContaining([
        "node_modules/.vitest-cache",
        "node_modules/.vite",
        ".turbo",
        "apps/web/dist",
        "packages/shared/dist",
      ]),
    );
    expect(NodeFS.existsSync(NodePath.join(worktree, "node_modules/.pnpm/pkg/index.js"))).toBe(
      true,
    );
    expect(NodeFS.existsSync(NodePath.join(worktree, "src/index.ts"))).toBe(true);
  }));

it("prunes only orphaned vitest blobs in the main checkout unless --all is passed", () =>
  withTempWorkspace((tmp) => {
    const main = NodePath.join(tmp, "main");
    NodeFS.mkdirSync(main);
    const { liveHash, orphanHash, nowMs } = seedCheckout(main, "main");
    expect(isLinkedGitWorktree(main)).toBe(false);

    const partial = cleanWorktreeCaches({ worktree: main, projectRoot: main, nowMs });
    expect(partial.mode).toBe("vitest-gc-only");
    expect(partial.removedPaths).toEqual(["node_modules/.vitest-cache (orphans)"]);
    expect(NodeFS.existsSync(NodePath.join(main, "node_modules/.vitest-cache", orphanHash))).toBe(
      false,
    );
    expect(NodeFS.existsSync(NodePath.join(main, "node_modules/.vitest-cache", liveHash))).toBe(
      true,
    );
    expect(NodeFS.existsSync(NodePath.join(main, "apps/web/dist/index.html"))).toBe(true);

    const full = cleanWorktreeCaches({ worktree: main, projectRoot: main, all: true, nowMs });
    expect(full.mode).toBe("full");
    expect(NodeFS.existsSync(NodePath.join(main, "apps/web/dist"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(main, "node_modules/.pnpm/pkg/index.js"))).toBe(true);
  }));
