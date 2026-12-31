// @effect-diagnostics nodeBuiltinImport:off -- tests verify real filesystem lstat/readlink/symlink invariants.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  OWNED_LINK_MANIFEST_FILENAME,
  cleanupClaudeSharedConfigAsync,
  isClaudeCredentialOrSessionEntry,
  syncClaudeSharedConfigAsync,
} from "./OwnedLink.ts";

const tempRoots: Array<string> = [];

async function makeTempRoot(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-owned-link-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

describe("OwnedLink", () => {
  it("syncs non-credential config and per-skill links, stays idempotent, and isolates credentials", async () => {
    const root = await makeTempRoot();
    const sourceDir = NodePath.join(root, "source-claude");
    const targetDir = NodePath.join(root, "account-a");

    await NodeFSP.mkdir(NodePath.join(sourceDir, "agents"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "commands"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "skills", "alpha"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "skills", "beta"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "sessions"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(sourceDir, "CLAUDE.md"), "# shared claude\n");
    await NodeFSP.writeFile(NodePath.join(sourceDir, "settings.json"), '{"theme":"dark"}\n');
    await NodeFSP.writeFile(NodePath.join(sourceDir, "skills", "alpha", "SKILL.md"), "alpha\n");
    await NodeFSP.writeFile(NodePath.join(sourceDir, "skills", "beta", "SKILL.md"), "beta\n");

    // Sensitive credential & session files in sourceDir MUST NEVER be shared.
    await NodeFSP.writeFile(NodePath.join(sourceDir, ".credentials.json"), '{"token":"secret"}\n');
    await NodeFSP.writeFile(NodePath.join(sourceDir, "oauth_tokens.json"), '{"oauth":"secret"}\n');
    await NodeFSP.writeFile(NodePath.join(sourceDir, "auth.json"), '{"auth":"secret"}\n');
    await NodeFSP.writeFile(NodePath.join(sourceDir, ".claude.json"), '{"account":"host"}\n');
    await NodeFSP.writeFile(
      NodePath.join(sourceDir, "skills", ".credentials.json"),
      '{"nested":"secret"}\n',
    );

    const first = await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
    expect(first.created.toSorted()).toEqual([
      "CLAUDE.md",
      "agents",
      "commands",
      "settings.json",
      "skills/alpha",
      "skills/beta",
    ]);
    expect(first.skippedConflicts).toEqual([]);

    // Verify real symlinks & targets.
    for (const rel of ["CLAUDE.md", "agents", "commands", "settings.json", "skills/alpha"]) {
      const linkPath = NodePath.join(targetDir, rel);
      const stats = await NodeFSP.lstat(linkPath);
      expect(stats.isSymbolicLink()).toBe(true);
      expect(await NodeFSP.readlink(linkPath)).toBe(NodePath.join(sourceDir, rel));
    }

    // Hard credential isolation assertions.
    for (const forbidden of [
      ".credentials.json",
      "oauth_tokens.json",
      "auth.json",
      ".claude.json",
      "sessions",
      "skills/.credentials.json",
    ]) {
      await expect(NodeFSP.lstat(NodePath.join(targetDir, forbidden))).rejects.toThrow();
    }

    // Second sync is 100% idempotent.
    const second = await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
    expect(second.created).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(second.removed).toEqual([]);
    expect(second.unchanged.toSorted()).toEqual([
      "CLAUDE.md",
      "agents",
      "commands",
      "settings.json",
      "skills/alpha",
      "skills/beta",
    ]);
  });

  it("never overwrites or deletes user-owned files, directories, or third-party symlinks", async () => {
    const root = await makeTempRoot();
    const sourceDir = NodePath.join(root, "source-claude");
    const thirdPartyDir = NodePath.join(root, "third-party");
    const targetDir = NodePath.join(root, "account-b");

    await NodeFSP.mkdir(NodePath.join(sourceDir, "skills", "shared-skill"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "skills", "custom"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "commands"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(sourceDir, "CLAUDE.md"), "source-claude-md\n");
    await NodeFSP.writeFile(NodePath.join(sourceDir, "settings.json"), '{"from":"source"}\n');

    await NodeFSP.mkdir(thirdPartyDir, { recursive: true });
    const thirdPartyCommands = NodePath.join(thirdPartyDir, "my-commands");
    await NodeFSP.mkdir(thirdPartyCommands, { recursive: true });

    // Pre-populate account targetDir with user-owned assets.
    await NodeFSP.mkdir(NodePath.join(targetDir, "skills", "custom"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(targetDir, "CLAUDE.md"), "user-owned-claude-md\n");
    await NodeFSP.writeFile(
      NodePath.join(targetDir, "skills", "custom", "SKILL.md"),
      "user-owned-skill\n",
    );
    await NodeFSP.symlink(thirdPartyCommands, NodePath.join(targetDir, "commands"));

    const synced = await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
    expect(synced.created.toSorted()).toEqual(["settings.json", "skills/shared-skill"]);
    expect(synced.skippedConflicts.toSorted()).toEqual(["CLAUDE.md", "commands", "skills/custom"]);

    // User assets remain untouched.
    expect((await NodeFSP.lstat(NodePath.join(targetDir, "CLAUDE.md"))).isFile()).toBe(true);
    expect(await NodeFSP.readFile(NodePath.join(targetDir, "CLAUDE.md"), "utf8")).toBe(
      "user-owned-claude-md\n",
    );
    expect((await NodeFSP.lstat(NodePath.join(targetDir, "skills", "custom"))).isDirectory()).toBe(
      true,
    );
    expect(
      await NodeFSP.readFile(NodePath.join(targetDir, "skills", "custom", "SKILL.md"), "utf8"),
    ).toBe("user-owned-skill\n");
    expect(await NodeFSP.readlink(NodePath.join(targetDir, "commands"))).toBe(thirdPartyCommands);

    // Cleanup removes only owned links and preserves all user assets.
    const cleaned = await cleanupClaudeSharedConfigAsync(targetDir);
    expect(cleaned.removed.toSorted()).toEqual(["settings.json", "skills/shared-skill"]);
    await expect(NodeFSP.lstat(NodePath.join(targetDir, "settings.json"))).rejects.toThrow();
    await expect(
      NodeFSP.lstat(NodePath.join(targetDir, "skills", "shared-skill")),
    ).rejects.toThrow();
    await expect(
      NodeFSP.lstat(NodePath.join(targetDir, OWNED_LINK_MANIFEST_FILENAME)),
    ).rejects.toThrow();

    expect(await NodeFSP.readFile(NodePath.join(targetDir, "CLAUDE.md"), "utf8")).toBe(
      "user-owned-claude-md\n",
    );
    expect(await NodeFSP.readlink(NodePath.join(targetDir, "commands"))).toBe(thirdPartyCommands);
  });

  it("handles source switching and source entry deletion cleanly", async () => {
    const root = await makeTempRoot();
    const sourceA = NodePath.join(root, "source-a");
    const sourceB = NodePath.join(root, "source-b");
    const targetDir = NodePath.join(root, "account-c");

    await NodeFSP.mkdir(NodePath.join(sourceA, "skills", "s1"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceA, "skills", "s2"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(sourceA, "CLAUDE.md"), "from-a\n");

    await NodeFSP.mkdir(NodePath.join(sourceB, "skills", "s1"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(sourceB, "CLAUDE.md"), "from-b\n");

    await syncClaudeSharedConfigAsync({ sourceDir: sourceA, targetDir });
    expect(await NodeFSP.readlink(NodePath.join(targetDir, "CLAUDE.md"))).toBe(
      NodePath.join(sourceA, "CLAUDE.md"),
    );

    // Switch to sourceB (which lacks skills/s2): s1 & CLAUDE.md update, s2 is removed.
    const switched = await syncClaudeSharedConfigAsync({ sourceDir: sourceB, targetDir });
    expect(switched.updated.toSorted()).toEqual(["CLAUDE.md", "skills/s1"]);
    expect(switched.removed).toEqual(["skills/s2"]);
    expect(await NodeFSP.readlink(NodePath.join(targetDir, "CLAUDE.md"))).toBe(
      NodePath.join(sourceB, "CLAUDE.md"),
    );
    await expect(NodeFSP.lstat(NodePath.join(targetDir, "skills", "s2"))).rejects.toThrow();

    // Delete CLAUDE.md from sourceB: owned link is removed on next sync.
    await NodeFSP.unlink(NodePath.join(sourceB, "CLAUDE.md"));
    const afterDelete = await syncClaudeSharedConfigAsync({ sourceDir: sourceB, targetDir });
    expect(afterDelete.removed).toEqual(["CLAUDE.md"]);
    await expect(NodeFSP.lstat(NodePath.join(targetDir, "CLAUDE.md"))).rejects.toThrow();
  });

  it("classifies credential and session entries as non-shareable", () => {
    expect(isClaudeCredentialOrSessionEntry(".credentials.json")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry("oauth.json")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry("auth-state.json")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry(".claude.json")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry("CLAUDE.md")).toBe(false);
    expect(isClaudeCredentialOrSessionEntry("my-skill")).toBe(false);
  });
});
