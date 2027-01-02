// @effect-diagnostics nodeBuiltinImport:off -- tests verify real filesystem lstat/readlink/realpath/symlink invariants.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import {
  cleanupClaudeSharedConfigAsync,
  isClaudeCredentialOrSessionEntry,
  syncClaudeSharedConfigAsync,
} from "./OwnedLink.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const MANIFEST_NAME = ".zxcz-owned-links.json";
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
  it("syncs non-credential symlinks and a sanitized settings.json copy, stays idempotent, and isolates credentials", async () => {
    const root = await makeTempRoot();
    const sourceDir = NodePath.join(root, "source-claude");
    const targetDir = NodePath.join(root, "account-a");

    await NodeFSP.mkdir(NodePath.join(sourceDir, "agents"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "commands"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "skills", "alpha"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "skills", "beta"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceDir, "sessions"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(sourceDir, "CLAUDE.md"), "# shared claude\n");
    const primarySettingsRaw = JSON.stringify(
      {
        theme: "dark",
        apiKeyHelper: "/usr/local/bin/get-key",
        awsAuthRefresh: "aws sso login",
        hooks: { env: { API_KEY: "secret" } },
        language: { header: "secret" },
        unknownAuthProvider: "secret",
        env: {
          ANTHROPIC_AUTH_TOKEN: "secret-token",
          ANTHROPIC_API_KEY: "sk-ant-secret",
          ANTHROPIC_BASE_URL: "http://10.0.0.5:8080",
          CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
          CUSTOM_SAFE_FLAG: "1",
          OTEL_EXPORTER_OTLP_HEADERS: "authorization=secret",
          CUSTOM_HEADERS: "secret",
          SESSION_COOKIE: "secret",
        },
      },
      null,
      2,
    );
    await NodeFSP.writeFile(NodePath.join(sourceDir, "settings.json"), primarySettingsRaw);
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

    // Verify real symlinks for CLAUDE.md/agents/commands/skills/*.
    for (const rel of ["CLAUDE.md", "agents", "commands", "skills/alpha"]) {
      const linkPath = NodePath.join(targetDir, rel);
      const stats = await NodeFSP.lstat(linkPath);
      expect(stats.isSymbolicLink()).toBe(true);
      expect(await NodeFSP.readlink(linkPath)).toBe(
        NodePath.join(await NodeFSP.realpath(sourceDir), rel),
      );
    }

    // Verify settings.json is a regular sanitized file (NOT a symlink) and stripped all credentials/endpoints.
    const targetSettingsPath = NodePath.join(targetDir, "settings.json");
    const targetSettingsStats = await NodeFSP.lstat(targetSettingsPath);
    expect(targetSettingsStats.isSymbolicLink()).toBe(false);
    expect(targetSettingsStats.isFile()).toBe(true);
    const targetSettings = JSON.parse(await NodeFSP.readFile(targetSettingsPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(targetSettings).toEqual({
      theme: "dark",
    });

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

    // Modifying secondary account's settings.json NEVER leaks to primary and is preserved as user-owned.
    await NodeFSP.writeFile(targetSettingsPath, '{"theme":"light","userOwned":true}\n');
    expect(await NodeFSP.readFile(NodePath.join(sourceDir, "settings.json"), "utf8")).toBe(
      primarySettingsRaw,
    );
    const afterUserEdit = await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
    expect(afterUserEdit.skippedConflicts).toContain("settings.json");
    expect(await NodeFSP.readFile(targetSettingsPath, "utf8")).toBe(
      '{"theme":"light","userOwned":true}\n',
    );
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

    // Cleanup removes only owned links and unmodified managed files; preserves all user assets.
    const cleaned = await cleanupClaudeSharedConfigAsync(targetDir);
    expect(cleaned.removed.toSorted()).toEqual(["settings.json", "skills/shared-skill"]);
    await expect(NodeFSP.lstat(NodePath.join(targetDir, "settings.json"))).rejects.toThrow();
    await expect(
      NodeFSP.lstat(NodePath.join(targetDir, "skills", "shared-skill")),
    ).rejects.toThrow();
    await expect(NodeFSP.lstat(NodePath.join(targetDir, MANIFEST_NAME))).rejects.toThrow();

    expect(await NodeFSP.readFile(NodePath.join(targetDir, "CLAUDE.md"), "utf8")).toBe(
      "user-owned-claude-md\n",
    );
    expect(await NodeFSP.readlink(NodePath.join(targetDir, "commands"))).toBe(thirdPartyCommands);
  });

  it("handles source switching, source entry deletion, and realpath boundary checks", async () => {
    const root = await makeTempRoot();
    const sourceA = NodePath.join(root, "source-a");
    const sourceB = NodePath.join(root, "source-b");
    const outsideSecret = NodePath.join(root, "outside-secret.txt");
    const targetDir = NodePath.join(root, "account-c");

    await NodeFSP.writeFile(outsideSecret, "secret\n");
    await NodeFSP.mkdir(NodePath.join(sourceA, "skills", "s1"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(sourceA, "skills", "s2"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(sourceA, "CLAUDE.md"), "from-a\n");
    // Symlink escaping sourceA must be rejected.
    await NodeFSP.symlink(outsideSecret, NodePath.join(sourceA, "skills", "escape"));

    await NodeFSP.mkdir(NodePath.join(sourceB, "skills", "s1"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(sourceB, "CLAUDE.md"), "from-b\n");

    const initial = await syncClaudeSharedConfigAsync({ sourceDir: sourceA, targetDir });
    expect(initial.created.toSorted()).toEqual(["CLAUDE.md", "skills/s1", "skills/s2"]);
    await expect(NodeFSP.lstat(NodePath.join(targetDir, "skills", "escape"))).rejects.toThrow();

    // Switch to sourceB (which lacks skills/s2): s1 & CLAUDE.md update, s2 is removed.
    const switched = await syncClaudeSharedConfigAsync({ sourceDir: sourceB, targetDir });
    expect(switched.updated.toSorted()).toEqual(["CLAUDE.md", "skills/s1"]);
    expect(switched.removed).toEqual(["skills/s2"]);
    expect(await NodeFSP.readlink(NodePath.join(targetDir, "CLAUDE.md"))).toBe(
      NodePath.join(await NodeFSP.realpath(sourceB), "CLAUDE.md"),
    );
    await expect(NodeFSP.lstat(NodePath.join(targetDir, "skills", "s2"))).rejects.toThrow();

    // Delete CLAUDE.md from sourceB: owned link is removed on next sync.
    await NodeFSP.unlink(NodePath.join(sourceB, "CLAUDE.md"));
    const afterDelete = await syncClaudeSharedConfigAsync({ sourceDir: sourceB, targetDir });
    expect(afterDelete.removed).toEqual(["CLAUDE.md"]);
    await expect(NodeFSP.lstat(NodePath.join(targetDir, "CLAUDE.md"))).rejects.toThrow();

    // Symlinked target pointing to same physical sourceDir is a safe no-op.
    const sameDirLink = NodePath.join(root, "source-b-alias");
    await NodeFSP.symlink(sourceB, sameDirLink);
    const sameDirResult = await syncClaudeSharedConfigAsync({
      sourceDir: sourceB,
      targetDir: sameDirLink,
    });
    expect(sameDirResult.created).toEqual([]);
  });

  it("revokes already-owned trees when nested entries become unsafe", async () => {
    const root = await makeTempRoot();
    const sourceDir = NodePath.join(root, "source");
    const targetDir = NodePath.join(root, "target");
    const trees = ["skills/alpha", "agents", "commands"];
    for (const tree of trees)
      await NodeFSP.mkdir(NodePath.join(sourceDir, tree, "nested"), { recursive: true });
    await syncClaudeSharedConfigAsync({ sourceDir, targetDir });

    const credential = NodePath.join(sourceDir, ".credentials.json");
    const settings = NodePath.join(sourceDir, "settings.json");
    const external = NodePath.join(root, "external");
    for (const file of [credential, settings, external]) await NodeFSP.writeFile(file, "{}");
    for (const [tree, destination] of trees.map(
      (tree, index) => [tree, [credential, external, settings][index]!] as const,
    )) {
      await NodeFSP.symlink(destination, NodePath.join(sourceDir, tree, "nested", "reference"));
    }

    const result = await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
    expect(result.removed.toSorted()).toEqual(trees.toSorted());
    for (const tree of trees)
      await expect(NodeFSP.lstat(NodePath.join(targetDir, tree))).rejects.toThrow();
  });

  it("serializes physical aliases and preserves links reached through a replaced parent", async () => {
    const root = await makeTempRoot();
    const sourceDir = NodePath.join(root, "source");
    const targetDir = NodePath.join(root, "target");
    const alias = NodePath.join(root, "alias");
    const external = NodePath.join(root, "external");
    await NodeFSP.mkdir(NodePath.join(sourceDir, "skills", "alpha"), { recursive: true });
    await NodeFSP.mkdir(targetDir);
    await NodeFSP.symlink(targetDir, alias, "dir");

    const results = await Promise.all([
      syncClaudeSharedConfigAsync({ sourceDir, targetDir }),
      syncClaudeSharedConfigAsync({ sourceDir, targetDir: alias }),
    ]);
    expect(results.flatMap((result) => result.created)).toEqual(["skills/alpha"]);
    expect(results.flatMap((result) => result.unchanged)).toEqual(["skills/alpha"]);

    await NodeFSP.rename(NodePath.join(targetDir, "skills"), external);
    await NodeFSP.symlink(external, NodePath.join(targetDir, "skills"), "dir");
    await NodeFSP.rmdir(NodePath.join(sourceDir, "skills", "alpha"));
    expect((await syncClaudeSharedConfigAsync({ sourceDir, targetDir })).removed).toEqual([]);
    expect((await cleanupClaudeSharedConfigAsync(alias)).preserved).toEqual(["skills/alpha"]);
    expect((await NodeFSP.lstat(NodePath.join(external, "alpha"))).isSymbolicLink()).toBe(true);
  });

  it("preserves an active home when a retired physical path is redirected to it", async () => {
    const root = await NodeFSP.realpath(await makeTempRoot());
    const sourceDir = NodePath.join(root, "source");
    const targetDir = NodePath.join(root, "target");
    const retiredDir = NodePath.join(root, "retired");
    await NodeFSP.mkdir(sourceDir);
    await NodeFSP.writeFile(NodePath.join(sourceDir, "settings.json"), '{"theme":"dark"}');
    await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
    await NodeFSP.symlink(targetDir, retiredDir, "dir");

    expect((await cleanupClaudeSharedConfigAsync(retiredDir, retiredDir)).removed).toEqual([]);
    expect(await NodeFSP.readFile(NodePath.join(targetDir, "settings.json"), "utf8")).toContain(
      "dark",
    );
  });

  it.effect("tightens an existing managed settings file to mode 0600", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      yield* Effect.promise(async () => {
        const root = await makeTempRoot();
        const sourceDir = NodePath.join(root, "source");
        const targetDir = NodePath.join(root, "target");
        const settingsPath = NodePath.join(targetDir, "settings.json");
        await NodeFSP.mkdir(sourceDir);
        await NodeFSP.writeFile(NodePath.join(sourceDir, "settings.json"), '{"theme":"dark"}');
        await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
        expect((await NodeFSP.stat(settingsPath)).mode & 0o777).toBe(0o600);
        await NodeFSP.chmod(settingsPath, 0o644);
        await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
        expect((await NodeFSP.stat(settingsPath)).mode & 0o777).toBe(0o600);
      });
    }),
  );

  it("recovers both settings hashes when an atomic replacement is interrupted", async () => {
    const root = await makeTempRoot();
    const sourceDir = NodePath.join(root, "source");
    const targetDir = NodePath.join(root, "target");
    await NodeFSP.mkdir(sourceDir);
    const sourceSettings = NodePath.join(sourceDir, "settings.json");
    const targetSettings = NodePath.join(await NodeFSP.realpath(root), "target", "settings.json");
    await NodeFSP.writeFile(sourceSettings, '{"theme":"dark"}');
    await syncClaudeSharedConfigAsync({ sourceDir, targetDir });
    await NodeFSP.writeFile(sourceSettings, '{"theme":"light"}');

    const { rename } = await vi.importActual<typeof NodeFSP>("node:fs/promises");
    const spy = vi.mocked(NodeFSP.rename).mockImplementation(async (from, to) => {
      if (to === targetSettings) throw new Error("interrupted replacement");
      await rename(from, to);
    });
    try {
      await expect(syncClaudeSharedConfigAsync({ sourceDir, targetDir })).rejects.toThrow(
        "interrupted replacement",
      );
    } finally {
      spy.mockReset();
    }
    expect(JSON.parse(await NodeFSP.readFile(targetSettings, "utf8"))).toEqual({ theme: "dark" });
    expect((await syncClaudeSharedConfigAsync({ sourceDir, targetDir })).updated).toEqual([
      "settings.json",
    ]);
    expect(JSON.parse(await NodeFSP.readFile(targetSettings, "utf8"))).toEqual({ theme: "light" });

    const manifestPath = NodePath.join(targetDir, MANIFEST_NAME);
    const manifest = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
    await NodeFSP.writeFile(manifestPath, JSON.stringify({ ...manifest, links: [] }));
    expect((await cleanupClaudeSharedConfigAsync(targetDir)).removed).toEqual([]);
    expect((await syncClaudeSharedConfigAsync({ sourceDir, targetDir })).unchanged).toEqual([]);
    expect(await NodeFSP.readFile(targetSettings, "utf8")).toContain("light");
  });

  it("keeps ownership of the old link if a source switch is interrupted", async () => {
    const root = await NodeFSP.realpath(await makeTempRoot());
    const sourceDir = NodePath.join(root, "old-source");
    const replacementDir = NodePath.join(root, "new-source");
    const targetDir = NodePath.join(root, "target");
    const targetGuide = NodePath.join(targetDir, "CLAUDE.md");

    for (const directory of [sourceDir, replacementDir]) {
      await NodeFSP.mkdir(directory);
      await NodeFSP.writeFile(NodePath.join(directory, "CLAUDE.md"), "# Guide\n");
    }
    await syncClaudeSharedConfigAsync({ sourceDir, targetDir });

    const { rename } = await vi.importActual<typeof NodeFSP>("node:fs/promises");
    const spy = vi.mocked(NodeFSP.rename).mockImplementation(async (from, to) => {
      if (to === targetGuide) throw new Error("interrupted link replacement");
      await rename(from, to);
    });
    try {
      await expect(
        syncClaudeSharedConfigAsync({ sourceDir: replacementDir, targetDir }),
      ).rejects.toThrow("interrupted link replacement");
    } finally {
      spy.mockReset();
    }
    expect(await NodeFSP.readlink(targetGuide)).toBe(NodePath.join(sourceDir, "CLAUDE.md"));
    expect((await cleanupClaudeSharedConfigAsync(targetDir)).removed).toEqual(["CLAUDE.md"]);
  });

  it("classifies credential and session entries as non-shareable", () => {
    expect(isClaudeCredentialOrSessionEntry(".credentials.json")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry("oauth.json")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry("auth-state.json")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry(".claude.json")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry(".env")).toBe(true);
    expect(isClaudeCredentialOrSessionEntry("CLAUDE.md")).toBe(false);
    expect(isClaudeCredentialOrSessionEntry("my-skill")).toBe(false);
  });
});
