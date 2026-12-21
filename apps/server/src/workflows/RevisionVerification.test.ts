import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";
import { redactSensitiveExcerpt } from "../memory/MemoryContent.ts";
import * as RevisionVerification from "./RevisionVerification.ts";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner
      .exitCode(ChildProcess.make("git", args, { cwd }))
      .pipe(Effect.tap((code) => Effect.sync(() => assert.equal(Number(code), 0)))),
  );

it.effect("binds a checked recipe to staged, unstaged, untracked and symlink changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* RevisionVerification.RevisionVerification;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-revision-verification-test-" });
    yield* git(root, ["init", "-q"]);
    yield* git(root, ["config", "user.name", "Verification Test"]);
    yield* git(root, ["config", "user.email", "verification@example.test"]);
    const tracked = path.join(root, "tracked.txt");
    const untracked = path.join(root, "untracked.bin");
    yield* fs.writeFileString(tracked, "base\n");
    yield* git(root, ["add", "--", "tracked.txt"]);
    yield* git(root, ["commit", "-qm", "initial"]);
    const base = yield* service.snapshot(root);
    assert.isNotNull(base);
    assert.isNull(yield* service.snapshot(path.dirname(root)));
    yield* fs.writeFileString(tracked, "staged\n");
    yield* git(root, ["add", "--", "tracked.txt"]);
    const staged = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(base, staged));
    yield* fs.writeFileString(tracked, "unstaged\n");
    const unstaged = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(staged, unstaged));
    yield* fs.writeFile(untracked, new Uint8Array([0, 1, 255]));
    const withBinary = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(unstaged, withBinary));
    yield* fs.writeFile(untracked, new Uint8Array([0, 2, 255]));
    const changedBinary = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(withBinary, changedBinary));
    const link = path.join(root, "link");
    yield* fs.symlink("tracked.txt", link);
    const withLink = yield* service.snapshot(root);
    yield* fs.remove(link);
    yield* fs.symlink("untracked.bin", link);
    const expected = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(withLink, expected));
    assert.isNotNull(expected);
    if (expected === null || base === null) return;

    const input = {
      cwd: root,
      recipe: "git-diff-check",
      expected,
      baseRevision: base.head,
      attempt: 1,
      runId: "revision-test",
      environmentId: "test",
      projectId: "fixture",
      proposalId: "proposal",
      proposalRevision: 2,
      tree: base.head,
    } as const;
    const passed = yield* service.verify(input);
    assert.equal(passed.outcome, "passed");
    assert.deepEqual(passed.before, passed.after);
    assert.notProperty(passed, "logPath");
    yield* fs.writeFileString(tracked, "whitespace error \n");
    const stale = yield* service.verify(input);
    assert.equal(stale.outcome, "stale");
    assert.isNull(stale.exitCode);
    const current = yield* service.snapshot(root);
    assert.isNotNull(current);
    if (current === null) return;
    const red = yield* service.verify({ ...input, expected: current });
    assert.equal(red.outcome, "failed");
    assert.isAbove(red.exitCode ?? 0, 0);
  }).pipe(Effect.provide([NodeServices.layer, RevisionVerification.layer])),
);

it.live("binds check-changed to the ignored inputs it reads around execution", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* RevisionVerification.RevisionVerification;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ignored-verification-test-" });
    yield* git(root, ["init", "-q"]);
    yield* git(root, ["config", "user.name", "Verification Test"]);
    yield* git(root, ["config", "user.email", "verification@example.test"]);
    yield* fs.writeFileString(path.join(root, ".gitignore"), ".env*\n.generated/\ncache/\n");
    yield* git(root, ["add", ".gitignore"]);
    yield* git(root, ["commit", "-qm", "initial"]);
    const env = path.join(root, ".env.local");
    const cache = path.join(root, "cache");
    const generated = path.join(root, ".generated");
    yield* fs.makeDirectory(cache);
    yield* fs.makeDirectory(generated);
    yield* fs.writeFileString(env, "IGNORED=1\n");
    const declaration = path.join(generated, "schema.d.ts");
    yield* fs.writeFileString(declaration, "export type Version = 1;\n");
    const expected = yield* service.snapshot(root, "check-changed");
    const ordinary = yield* service.snapshot(root, "git-diff-check");
    assert.isNotNull(expected);
    assert.isNotNull(ordinary);
    if (expected === null || ordinary === null) return;
    yield* fs.writeFileString(path.join(cache, "data.txt"), "unrelated ignored file\n");
    assert.deepEqual(yield* service.snapshot(root, "check-changed"), expected);
    yield* fs.writeFileString(declaration, "export type Version = 2;\n");
    assert.deepEqual(yield* service.snapshot(root, "git-diff-check"), ordinary);
    const input = {
      cwd: root,
      recipe: "check-changed",
      expected,
      baseRevision: expected.head,
      attempt: 1,
      runId: "ignored-revision-test",
      environmentId: "test",
      projectId: "fixture",
      proposalId: "proposal",
      proposalRevision: 1,
      tree: expected.head,
    } as const;
    const staleBefore = yield* service.verify(input);
    assert.equal(staleBefore.outcome, "stale");
    assert.isNull(staleBefore.exitCode);
    assert.notDeepEqual(staleBefore.before, expected);

    if ((yield* HostProcess.Platform) === "win32") return;
    const bin = path.join(root, ".git");
    const vp = path.join(bin, "vp");
    yield* fs.writeFileString(vp, "#!/bin/sh\nprintf 'IGNORED=2\\n' > .env.local\n");
    yield* fs.chmod(vp, 0o700);
    const hostPath = yield* Config.String("PATH");
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("PATH", `${bin}:${hostPath}`)),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    assert.isNotNull(staleBefore.before);
    if (staleBefore.before === null) return;
    const staleAfter = yield* service.verify({ ...input, expected: ordinary });
    assert.equal(staleAfter.exitCode, 0);
    assert.equal(staleAfter.outcome, "stale");
    assert.deepEqual(staleAfter.before, staleBefore.before);
    assert.notDeepEqual(staleAfter.before, staleAfter.after);
  }).pipe(Effect.provide([NodeServices.layer, RevisionVerification.layer])),
);

it.live(
  "fails targeted-tests cleanly on zero matches, redacts failureExcerpt, and catches empty runner passes",
  () => {
    const inheritedPath = process.env.PATH ?? "";
    return Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* RevisionVerification.RevisionVerification;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-targeted-tests-" });
      yield* git(root, ["init", "-q"]);
      yield* git(root, ["config", "user.name", "Targeted Test"]);
      yield* git(root, ["config", "user.email", "targeted@example.test"]);
      yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
      const srcFile = path.join(root, "src", "alpha.ts");
      yield* fs.writeFileString(srcFile, "export const alpha = 1;\n");
      yield* git(root, ["add", "--", "."]);
      yield* git(root, ["commit", "-q", "-m", "init"]);

      const base = yield* service.snapshot(root, "targeted-tests");
      assert.isNotNull(base);
      if (base === null) return;

      // 1. Zero-test guard: changed src file with no matching test fails immediately.
      yield* fs.writeFileString(srcFile, "export const alpha = 2;\n");
      const noMatchSnap = yield* service.snapshot(root, "targeted-tests");
      assert.isNotNull(noMatchSnap);
      if (noMatchSnap === null) return;
      const noMatch = yield* service.verify({
        cwd: root,
        recipe: "targeted-tests",
        expected: noMatchSnap,
        baseRevision: base.head,
        attempt: 1,
        runId: "run-targeted-empty",
        environmentId: "env",
        projectId: "proj",
        proposalId: "prop",
        proposalRevision: 1,
        tree: noMatchSnap.head,
      });
      assert.equal(noMatch.outcome, "failed");
      assert.equal(noMatch.exitCode, 1);
      assert.include(noMatch.failureExcerpt ?? "", "No targeted test files matched");

      // 2. Sibling .test.ts runs via fake `vp` and redacts ANSI + secrets + key blocks from failureExcerpt.
      const testFile = path.join(root, "src", "alpha.test.ts");
      yield* fs.writeFileString(testFile, "export {};\n");
      yield* fs.writeFileString(path.join(root, ".gitignore"), "src/alpha.ignored.test.ts\n");
      yield* fs.writeFileString(path.join(root, "src", "alpha.ignored.test.ts"), "export {};\n");
      const withTestSnap = yield* service.snapshot(root, "targeted-tests");
      assert.isNotNull(withTestSnap);
      if (withTestSnap === null) return;

      const fakeBin = path.join(root, ".git", "fake-bin");
      const argsLog = path.join(root, ".git", "vp-args.log");
      yield* fs.makeDirectory(fakeBin, { recursive: true });
      yield* fs.writeFileString(
        path.join(fakeBin, "vp"),
        `#!/bin/sh
printf '%s\\n' "$@" > "${argsLog}"
REPORT=""
for arg in "$@"; do
  case "$arg" in
    --outputFile=*) REPORT=\${arg#--outputFile=} ;;
  esac
done
if [ -f "${path.join(root, ".git", "pass-valid")}" ]; then
  if [ -n "$OPENAI_API_KEY" ]; then
    echo "LEAKED_OPENAI_API_KEY"
    exit 1
  fi
  if [ -z "$ZXCZ_HOME" ] || [ "$ZXCZ_HOME" != "$T3CODE_HOME" ]; then
    echo "MISSING_OR_MISMATCHED_ZXCZ_HOME"
    exit 1
  fi
  printf '{"numTotalTests":1,"numPassedTests":1,"numFailedTests":0}' > "$REPORT"
  echo "1 passed (1)"
  exit 0
fi
if [ -f "${path.join(root, ".git", "all-skipped")}" ]; then
  printf '{"numTotalTests":1,"numPassedTests":0,"numFailedTests":0}' > "$REPORT"
  exit 0
fi
if [ -f "${path.join(root, ".git", "empty-pass")}" ]; then
  echo "No test files found"
  exit 0
fi
printf '\\033[31mAssertionError\\033[0m: expected 1 to equal 2\\nAuthorization: Bearer secret_token_12345\\n-----BEGIN OPENSSH PRIVATE KEY-----\\nb3BlbnNzaC1rZXktdjEAAAAACm9wZW5zc2gtYm9keS1ibG9jaw==\\n'
exit 1
`,
      );
      yield* fs.chmod(path.join(fakeBin, "vp"), 0o700);
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("PATH", `${fakeBin}:${inheritedPath}`)),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );

      const failed = yield* service.verify({
        cwd: root,
        recipe: "targeted-tests",
        expected: withTestSnap,
        baseRevision: base.head,
        attempt: 1,
        runId: "run-targeted-fail",
        environmentId: "env",
        projectId: "proj",
        proposalId: "prop",
        proposalRevision: 1,
        tree: withTestSnap.head,
      });
      assert.equal(failed.outcome, "failed");
      const recordedArgs = yield* fs.readFileString(argsLog);
      assert.include(recordedArgs, "src/alpha.test.ts");
      assert.notInclude(recordedArgs, "src/alpha.ignored.test.ts");
      assert.include(failed.failureExcerpt ?? "", "AssertionError");
      assert.notInclude(failed.failureExcerpt ?? "", "secret_token_12345");
      assert.notInclude(failed.failureExcerpt ?? "", "b3BlbnNzaC1rZXktdjE");
      assert.notInclude(failed.failureExcerpt ?? "", "\u001b[");

      // 3. Exit 0 without JSON report OR with all-skipped tests still fails.
      yield* fs.writeFileString(path.join(root, ".git", "empty-pass"), "1\n");
      const sneakyEmpty = yield* service.verify({
        cwd: root,
        recipe: "targeted-tests",
        expected: withTestSnap,
        baseRevision: base.head,
        attempt: 2,
        runId: "run-targeted-sneaky",
        environmentId: "env",
        projectId: "proj",
        proposalId: "prop",
        proposalRevision: 1,
        tree: withTestSnap.head,
      });
      assert.equal(sneakyEmpty.outcome, "failed");

      yield* fs.remove(path.join(root, ".git", "empty-pass"));
      yield* fs.writeFileString(path.join(root, ".git", "all-skipped"), "1\n");
      const allSkipped = yield* service.verify({
        cwd: root,
        recipe: "targeted-tests",
        expected: withTestSnap,
        baseRevision: base.head,
        attempt: 2,
        runId: "run-targeted-skipped",
        environmentId: "env",
        projectId: "proj",
        proposalId: "prop",
        proposalRevision: 1,
        tree: withTestSnap.head,
      });
      assert.equal(allSkipped.outcome, "failed");

      // 4. Valid JSON report with >= 1 executed test passes cleanly, and emoji excerpts stay <= 1200 UTF-16 units.
      yield* fs.remove(path.join(root, ".git", "all-skipped"));
      yield* fs.writeFileString(path.join(root, ".git", "pass-valid"), "1\n");
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("OPENAI_API_KEY", "sk-secret-env-should-not-leak")),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const validPass = yield* service.verify({
        cwd: root,
        recipe: "targeted-tests",
        expected: withTestSnap,
        baseRevision: base.head,
        attempt: 1,
        runId: "run-targeted-pass",
        environmentId: "env",
        projectId: "proj",
        proposalId: "prop",
        proposalRevision: 1,
        tree: withTestSnap.head,
      });
      assert.equal(validPass.outcome, "passed");

      const emojiRedacted = redactSensitiveExcerpt("🚀".repeat(900), 1200);
      assert.isAtMost(emojiRedacted.length, 1200);
      assert.isTrue(emojiRedacted.isWellFormed());

      // Multi-line JSON credential must be redacted even if tail-clipping removes the key line.
      const multilineSecret = `{"password":\n"super_secret_value_xyz"}\n${"x".repeat(1210)}`;
      const redactedMultiline = redactSensitiveExcerpt(multilineSecret, 1200);
      assert.notInclude(redactedMultiline, "super_secret_value_xyz");
    }).pipe(Effect.provide([NodeServices.layer, RevisionVerification.layer]));
  },
);
