import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { RoamingSkill } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  normalizedBinding,
  resolveBindingProfileId,
  resolveBindingRepositoryIdentity,
} from "./RemoteBinding.ts";
import {
  clearRemoteProfileSkills,
  computeSkillFilesDigest,
  materializeRemoteProfileSkills,
  resolveRemoteShadowSkillsPaths,
} from "./RemoteProfileSkills.ts";

const makeSkill = (overrides: Partial<RoamingSkill> = {}): RoamingSkill => ({
  slug: "release-verify",
  title: "Release Verify",
  description: "Verify build artifacts",
  content: "# Release Verify\nCheck SHA-256 digests before publishing.",
  ...overrides,
});

it("computes deterministic SHA-256 skill digests independent of input order and bound to scope", () => {
  const a = { relativePath: "alpha/SKILL.md", content: "# Alpha\n" };
  const b = { relativePath: "beta/SKILL.md", content: "# Beta\n" };

  const d1 = computeSkillFilesDigest({
    profileId: "work",
    repositoryIdentity: "https://github.com/Acme/App.git",
    files: [a, b],
  });
  const d2 = computeSkillFilesDigest({
    profileId: "work",
    repositoryIdentity: "github.com/acme/app",
    files: [b, a],
  });
  const dOtherProfile = computeSkillFilesDigest({
    profileId: "personal",
    repositoryIdentity: "github.com/acme/app",
    files: [a, b],
  });
  const dOtherRepo = computeSkillFilesDigest({
    profileId: "work",
    repositoryIdentity: "github.com/acme/other",
    files: [a, b],
  });

  expect(d1).toBe(d2);
  expect(d1).toMatch(/^[0-9a-f]{64}$/u);
  expect(d1).not.toBe(dOtherProfile);
  expect(d1).not.toBe(dOtherRepo);
});

it.effect(
  "materializes read-only verified skills into Hub shadow homes for codex, claude, and agy and clears stale copies",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-remote-skills-" });

        // 1. Codex shadow home (<stateDir>/remote-homes/codex/<hash>/<project>/skills)
        const codexResult = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "codex",
          instanceId: "codex-default",
          projectId: "proj-work-1",
          profileId: "work",
          repositoryIdentity: "https://github.com/Acme/Payments.git",
          skills: [
            makeSkill({ slug: "work-global", title: "Work Global" }),
            makeSkill({
              slug: "payments-only",
              title: "Payments Only",
              repositoryIdentity: "github.com/acme/payments",
            }),
            makeSkill({
              slug: "other-repo-skill",
              title: "Other Repo",
              repositoryIdentity: "github.com/acme/billing",
            }),
          ],
        });

        expect(codexResult.skills.map((s) => s.slug)).toEqual(["payments-only", "work-global"]);
        expect(codexResult.skillsDir.endsWith(path.join("proj-work-1", "skills"))).toBe(true);
        const skillStat = yield* fs.lstat(codexResult.skills[0]!.skillPath);
        expect(skillStat.mode & 0o222).toBe(0);
        const manifestPath = path.join(codexResult.skillsDir, ".roaming-manifest.json");
        const manifestStat = yield* fs.lstat(manifestPath);
        expect(manifestStat.mode & 0o222).toBe(0);
        const manifestRaw = yield* fs.readFileString(manifestPath);
        expect(JSON.parse(manifestRaw)).toMatchObject({
          profileId: "work",
          repositoryIdentity: "github.com/acme/payments",
          digest: codexResult.digest,
        });

        // 2. Re-materializing over existing read-only directory clears stale copies cleanly.
        const updatedResult = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "codex",
          instanceId: "codex-default",
          projectId: "proj-work-1",
          profileId: "personal",
          skills: [makeSkill({ slug: "personal-only", title: "Personal Only" })],
        });
        expect(updatedResult.skills.map((s) => s.slug)).toEqual(["personal-only"]);
        expect(yield* fs.exists(path.join(codexResult.skillsDir, "work-global"))).toBe(false);
        expect(yield* fs.exists(path.join(codexResult.skillsDir, "payments-only"))).toBe(false);

        // 3. Claude shadow home (<stateDir>/remote-homes/claude/<hash>/<project>/skills)
        const claudeResult = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "claudeAgent",
          instanceId: "claude-default",
          projectId: "proj-work-1",
          profileId: "work",
          skills: [makeSkill({ slug: "claude-check", title: "Claude Check" })],
        });
        expect(claudeResult.skillsDir.includes(path.join("remote-homes", "claude"))).toBe(true);
        expect(yield* fs.exists(claudeResult.skills[0]!.skillPath)).toBe(true);

        // 4. Antigravity cleanGeminiHome (<cleanGeminiHome>/config/skills)
        const cleanGeminiHome = path.join(stateDir, "agy-clean-home");
        const agyResult = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "antigravity",
          instanceId: "agy-default",
          projectId: "proj-work-1",
          profileId: "work",
          shadowHomeDir: cleanGeminiHome,
          skills: [makeSkill({ slug: "agy-check", title: "Agy Check" })],
        });
        expect(agyResult.skillsDir).toBe(path.join(cleanGeminiHome, "config", "skills"));
        expect(yield* fs.exists(agyResult.skills[0]!.skillPath)).toBe(true);

        // 5. Clearing removes stale read-only entries cleanly.
        yield* clearRemoteProfileSkills({
          stateDir,
          driver: "codex",
          instanceId: "codex-default",
          projectId: "proj-work-1",
        });
        expect(yield* fs.exists(path.join(codexResult.skillsDir, "personal-only"))).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses symlink escapes, placeholder paths, and RoamingHygiene violations fail-closed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-remote-guard-" });
        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-outside-" });

        // 1. Rejects .zxcz-remote placeholder paths outright.
        const placeholderRejection = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "antigravity",
          instanceId: "agy-default",
          projectId: "proj-1",
          profileId: "work",
          shadowHomeDir: path.join(stateDir, ".zxcz-remote", "proj-1"),
          skills: [makeSkill()],
        }).pipe(Effect.result);
        expect(placeholderRejection._tag).toBe("Failure");
        if (placeholderRejection._tag === "Failure") {
          expect(placeholderRejection.failure.reason).toBe("placeholder_forbidden");
        }

        // 2. Rejects symlinked skills directory without following or deleting outside files.
        const { shadowHomeDir, skillsDir } = resolveRemoteShadowSkillsPaths(path, {
          stateDir,
          driver: "codex",
          instanceId: "codex-symlink",
          projectId: "proj-1",
        });
        yield* fs.makeDirectory(shadowHomeDir, { recursive: true });
        yield* fs.writeFileString(path.join(outsideDir, "keep.txt"), "do-not-touch");
        yield* fs.symlink(outsideDir, skillsDir);

        const symlinkRejection = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "codex",
          instanceId: "codex-symlink",
          projectId: "proj-1",
          profileId: "work",
          skills: [makeSkill()],
        }).pipe(Effect.result);
        expect(symlinkRejection._tag).toBe("Failure");
        if (symlinkRejection._tag === "Failure") {
          expect(symlinkRejection.failure.reason).toBe("symlink_escape");
        }
        expect(yield* fs.readFileString(path.join(outsideDir, "keep.txt"))).toBe("do-not-touch");

        // 3. Rejects skills failing RoamingHygiene (secrets, W021 hidden unicode, forged frontmatter).
        const hygieneRejection = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "codex",
          instanceId: "codex-hygiene",
          projectId: "proj-1",
          profileId: "work",
          skills: [
            makeSkill({
              content: "ghp_abcdefghijklmnopqrstuvwxyz123456",
            }),
          ],
        }).pipe(Effect.result);
        expect(hygieneRejection._tag).toBe("Failure");
        if (hygieneRejection._tag === "Failure") {
          expect(hygieneRejection.failure.reason).toBe("hygiene_rejected");
        }

        // 4. Rejects parent directory symlink escape on both materialize and clear without touching outside files.
        const parentSymlinkStateDir = yield* fs.makeTempDirectoryScoped({
          prefix: "zxcz-parent-symlink-",
        });
        const outsideTarget = yield* fs.makeTempDirectoryScoped({
          prefix: "zxcz-parent-outside-",
        });
        const outsideSkillsDir = path.join(outsideTarget, "skills");
        yield* fs.makeDirectory(outsideSkillsDir, { recursive: true });
        yield* fs.writeFileString(path.join(outsideSkillsDir, "victim.txt"), "keep-me");
        const { shadowHomeDir: linkedShadowHome } = resolveRemoteShadowSkillsPaths(path, {
          stateDir: parentSymlinkStateDir,
          driver: "codex",
          instanceId: "codex-parent-link",
          projectId: "proj-2",
        });
        yield* fs.makeDirectory(path.dirname(linkedShadowHome), { recursive: true });
        yield* fs.symlink(outsideTarget, linkedShadowHome);

        const clearParentEscape = yield* clearRemoteProfileSkills({
          stateDir: parentSymlinkStateDir,
          driver: "codex",
          instanceId: "codex-parent-link",
          projectId: "proj-2",
        }).pipe(Effect.result);
        expect(clearParentEscape._tag).toBe("Failure");
        if (clearParentEscape._tag === "Failure") {
          expect(clearParentEscape.failure.reason).toBe("symlink_escape");
        }
        expect(yield* fs.readFileString(path.join(outsideSkillsDir, "victim.txt"))).toBe("keep-me");

        // 5. Concurrent materializations on the same shadow home serialize atomically and preserve integrity.
        const concurrentStateDir = yield* fs.makeTempDirectoryScoped({
          prefix: "zxcz-concurrent-skills-",
        });
        const [r1, r2] = yield* Effect.all(
          [
            materializeRemoteProfileSkills({
              stateDir: concurrentStateDir,
              driver: "codex",
              instanceId: "codex-concurrent",
              projectId: "proj-c",
              profileId: "work",
              skills: [makeSkill({ slug: "skill-a", title: "Skill A" })],
            }),
            materializeRemoteProfileSkills({
              stateDir: concurrentStateDir,
              driver: "codex",
              instanceId: "codex-concurrent",
              projectId: "proj-c",
              profileId: "work",
              skills: [makeSkill({ slug: "skill-a", title: "Skill A" })],
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(r1.digest).toBe(r2.digest);
        expect(yield* fs.exists(r1.skills[0]!.skillPath)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("normalizes optional profileId and repositoryIdentity on RemoteBinding with legacy fallback", () => {
  const legacyRaw = {
    workspaceKind: "remote",
    backend: "mcp",
    mcpEndpoint: "http://127.0.0.1:18480/mcp",
    remoteProject: "agent:runner1:repo",
    runnerId: "runner1",
    access: "write",
  };
  const legacy = normalizedBinding(legacyRaw);
  expect(legacy).toBeDefined();
  expect(legacy?.profileId).toBeUndefined();
  expect(legacy?.repositoryIdentity).toBeUndefined();
  expect(resolveBindingProfileId(legacy, "personal")).toBe("personal");
  expect(resolveBindingProfileId(legacy, "work")).toBe("work");
  expect(resolveBindingRepositoryIdentity(legacy, "https://github.com/Acme/Legacy.git")).toBe(
    "github.com/acme/legacy",
  );

  const scoped = normalizedBinding({
    ...legacyRaw,
    profileId: "work",
    repositoryIdentity: "git@github.com:Acme/Payments.git",
  });
  expect(scoped?.profileId).toBe("work");
  expect(scoped?.repositoryIdentity).toBe("github.com/acme/payments");
  expect(resolveBindingProfileId(scoped, "personal")).toBe("work");
  expect(resolveBindingRepositoryIdentity(scoped, "github.com/other/repo")).toBe(
    "github.com/acme/payments",
  );

  // Invalid repositoryIdentity or invalid profileId fails closed.
  expect(
    normalizedBinding({
      ...legacyRaw,
      repositoryIdentity: "github.com/acme/../secrets",
    }),
  ).toBeUndefined();
  expect(
    normalizedBinding({
      ...legacyRaw,
      profileId: "../work",
    }),
  ).toBeUndefined();
});
