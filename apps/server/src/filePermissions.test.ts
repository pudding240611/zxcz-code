// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as ServerConfig from "./config.ts";
import {
  applyRestrictiveUmask,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  RESTRICTIVE_UMASK,
  tightenStateDirPermissions,
} from "./filePermissions.ts";

function modeBits(targetPath: string): number {
  return NodeFS.lstatSync(targetPath).mode & 0o777;
}

describe("filePermissions", () => {
  it.effect("applies umask 0o077 on POSIX unless in test mode or opted out", () =>
    Effect.gen(function* () {
      const applied: Array<number> = [];
      const mockSetUmask = (mask: number) => {
        applied.push(mask);
        return 0o022;
      };

      assert.equal(
        yield* applyRestrictiveUmask({ platform: "linux", env: {}, setUmask: mockSetUmask }),
        0o022,
      );
      assert.deepEqual(applied, [RESTRICTIVE_UMASK]);

      assert.equal(
        yield* applyRestrictiveUmask({ platform: "win32", env: {}, setUmask: mockSetUmask }),
        undefined,
      );
      assert.equal(
        yield* applyRestrictiveUmask({
          platform: "linux",
          env: { VITEST: "true" },
          setUmask: mockSetUmask,
        }),
        undefined,
      );
      assert.equal(
        yield* applyRestrictiveUmask({
          platform: "linux",
          env: { NODE_ENV: "test" },
          setUmask: mockSetUmask,
        }),
        undefined,
      );
      assert.equal(
        yield* applyRestrictiveUmask({
          platform: "linux",
          env: { ZXCZ_KEEP_UMASK: "1" },
          setUmask: mockSetUmask,
        }),
        undefined,
      );
      assert.equal(
        yield* applyRestrictiveUmask({
          platform: "linux",
          env: { ZXCZ_KEEP_UMASK: "0", T3CODE_KEEP_UMASK: "1" },
          setUmask: mockSetUmask,
        }),
        0o022,
      );
      assert.equal(
        yield* applyRestrictiveUmask({
          platform: "linux",
          env: { ZXCZ_KEEP_UMASK: "   ", T3CODE_KEEP_UMASK: "1" },
          setUmask: mockSetUmask,
        }),
        0o022,
      );
      assert.deepEqual(applied, [RESTRICTIVE_UMASK, RESTRICTIVE_UMASK, RESTRICTIVE_UMASK]);
    }),
  );

  it.effect(
    "tightens loose userdata directories and files on startup without following symlinks",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-file-perms-"));
        const baseDir = NodePath.join(tempRoot, "home");
        const outsideDir = NodePath.join(tempRoot, "outside");
        const outsideFile = NodePath.join(outsideDir, "public.txt");
        try {
          NodeFS.mkdirSync(outsideDir, { recursive: true, mode: 0o755 });
          NodeFS.chmodSync(outsideDir, 0o755);
          NodeFS.writeFileSync(outsideFile, "outside");
          NodeFS.chmodSync(outsideFile, 0o644);

          const derived = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
          const looseDirs = [
            derived.stateDir,
            derived.logsDir,
            derived.providerLogsDir,
            derived.attachmentsDir,
            NodePath.join(derived.stateDir, "provider-processes"),
            NodePath.join(derived.stateDir, "server-browser"),
            derived.environmentThemesDir,
          ];
          for (const dir of looseDirs) {
            NodeFS.mkdirSync(dir, { recursive: true });
            NodeFS.chmodSync(dir, 0o775);
          }

          const looseFiles = [
            derived.dbPath,
            `${derived.dbPath}-wal`,
            `${derived.dbPath}-shm`,
            NodePath.join(derived.stateDir, "server-owner.sqlite"),
            derived.environmentIdPath,
            NodePath.join(derived.stateDir, "compacted-at"),
            NodePath.join(derived.providerLogsDir, "events.thread-1.log"),
          ];
          for (const file of looseFiles) {
            NodeFS.writeFileSync(file, "data");
            NodeFS.chmodSync(file, 0o664);
          }

          const executableFile = NodePath.join(derived.stateDir, "server-browser", "launcher.sh");
          NodeFS.writeFileSync(executableFile, "#!/bin/sh\n");
          NodeFS.chmodSync(executableFile, 0o755);

          NodeFS.symlinkSync(outsideFile, NodePath.join(derived.stateDir, "outside-file-link"));
          NodeFS.symlinkSync(outsideDir, NodePath.join(derived.stateDir, "outside-dir-link"));

          yield* ServerConfig.ensureServerDirectories(derived);

          for (const dir of looseDirs) {
            assert.equal(modeBits(dir), PRIVATE_DIR_MODE, dir);
          }
          for (const file of looseFiles) {
            assert.equal(modeBits(file), PRIVATE_FILE_MODE, file);
          }
          assert.equal(modeBits(executableFile), 0o700);
          assert.equal(modeBits(outsideDir), 0o755);
          assert.equal(modeBits(outsideFile), 0o644);

          // Symlinked stateDir root is never followed.
          const symlinkedRoot = NodePath.join(tempRoot, "linked-state");
          NodeFS.symlinkSync(outsideDir, symlinkedRoot);
          const symlinkResult = yield* tightenStateDirPermissions(symlinkedRoot);
          assert.deepEqual(symlinkResult, { tightened: 0, failures: 0 });
          assert.equal(modeBits(outsideDir), 0o755);
          assert.equal(modeBits(outsideFile), 0o644);
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("supports git worktrees and spawned child processes under umask 0o077", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-umask-worktree-"));
      const repoDir = NodePath.join(tempRoot, "repo");
      const worktreeDir = NodePath.join(tempRoot, "wt");
      const previousUmask = process.umask(RESTRICTIVE_UMASK);
      try {
        NodeFS.mkdirSync(repoDir, { recursive: true });
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        };
        NodeChildProcess.execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, env: gitEnv });
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\n");
        NodeChildProcess.execFileSync("git", ["add", "README.md"], { cwd: repoDir, env: gitEnv });
        NodeChildProcess.execFileSync("git", ["commit", "-m", "init"], {
          cwd: repoDir,
          env: gitEnv,
        });

        NodeChildProcess.execFileSync("git", ["worktree", "add", "-b", "feat", worktreeDir], {
          cwd: repoDir,
          env: gitEnv,
        });
        const childOut = NodeChildProcess.execFileSync(
          process.execPath,
          [
            "-e",
            "const fs = require('node:fs'); fs.writeFileSync('child.txt', 'ok'); console.log('ok');",
          ],
          { cwd: worktreeDir, encoding: "utf8" },
        );

        assert.equal(childOut.trim(), "ok");
        assert.equal(modeBits(NodePath.join(worktreeDir, "child.txt")), PRIVATE_FILE_MODE);
        assert.equal(modeBits(worktreeDir), PRIVATE_DIR_MODE);
      } finally {
        process.umask(previousUmask);
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }),
  );
});
