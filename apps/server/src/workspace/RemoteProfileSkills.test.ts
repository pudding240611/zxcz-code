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
  ROAMING_SKILL_SNAPSHOTS_DIR_NAME,
  computeSkillFilesDigest,
  isImmutableRoamingSkillsSnapshotDir,
  materializeRemoteProfileSkills,
  resolveImmutableSkillSnapshotPaths,
  sanitizeRemoteProfileConfig,
  unlockSkillSnapshotsDir,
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
  "publishes immutable content-addressed read-only skill snapshots so concurrent dual-profile turns never overwrite each other",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-remote-skills-" });
        yield* Effect.addFinalizer(() =>
          unlockSkillSnapshotsDir(stateDir).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ),
        );

        // 1. Concurrent work and personal materializations publish to separate immutable snapshots.
        const [workResult, personalResult] = yield* Effect.all(
          [
            materializeRemoteProfileSkills({
              stateDir,
              driver: "codex",
              instanceId: "codex-default",
              projectId: "proj-shared",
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
            }),
            materializeRemoteProfileSkills({
              stateDir,
              driver: "codex",
              instanceId: "codex-default",
              projectId: "proj-shared",
              profileId: "personal",
              skills: [makeSkill({ slug: "personal-only", title: "Personal Only" })],
            }),
          ],
          { concurrency: "unbounded" },
        );

        expect(workResult.skills.map((s) => s.slug)).toEqual(["payments-only", "work-global"]);
        expect(personalResult.skills.map((s) => s.slug)).toEqual(["personal-only"]);
        expect(workResult.skillsDir).not.toBe(personalResult.skillsDir);
        expect(isImmutableRoamingSkillsSnapshotDir(workResult.skillsDir)).toBe(true);
        expect(isImmutableRoamingSkillsSnapshotDir(personalResult.skillsDir)).toBe(true);
        expect(workResult.skillsDir).toContain(ROAMING_SKILL_SNAPSHOTS_DIR_NAME);

        // Both snapshots remain intact and read-only (files 0o400, dirs 0o500) simultaneously.
        const workSkillStat = yield* fs.lstat(workResult.skills[0]!.skillPath);
        expect(workSkillStat.mode & 0o222).toBe(0);
        const workSkillsDirStat = yield* fs.lstat(workResult.skillsDir);
        expect(workSkillsDirStat.mode & 0o222).toBe(0);
        const workSnapshotDirStat = yield* fs.lstat(workResult.snapshotDir);
        expect(workSnapshotDirStat.mode & 0o222).toBe(0);
        expect(yield* fs.exists(workResult.skills[0]!.skillPath)).toBe(true);
        expect(yield* fs.exists(personalResult.skills[0]!.skillPath)).toBe(true);

        const manifestPath = path.join(workResult.skillsDir, ".roaming-manifest.json");
        const manifestStat = yield* fs.lstat(manifestPath);
        expect(manifestStat.mode & 0o222).toBe(0);
        const manifestRaw = yield* fs.readFileString(manifestPath);
        expect(JSON.parse(manifestRaw)).toMatchObject({
          profileId: "work",
          repositoryIdentity: "github.com/acme/payments",
          digest: workResult.digest,
        });

        // 2. Identical re-materialization reuses the immutable snapshot idempotently.
        const reused = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "claudeAgent",
          instanceId: "claude-default",
          projectId: "proj-shared",
          profileId: "personal",
          skills: [makeSkill({ slug: "personal-only", title: "Personal Only" })],
        });
        expect(reused.skillsDir).toBe(personalResult.skillsDir);
        expect(reused.digest).toBe(personalResult.digest);

        // 3. If an unexpected extra file is planted in a snapshot directory, exact tree check
        // refuses reuse and atomically rebuilds a clean read-only snapshot without the extra file.
        yield* fs.chmod(personalResult.skillsDir, 0o700);
        const plantedPath = path.join(personalResult.skillsDir, "unverified-extra.txt");
        yield* fs.writeFileString(plantedPath, "rogue");
        expect(yield* fs.exists(plantedPath)).toBe(true);

        const rebuilt = yield* materializeRemoteProfileSkills({
          stateDir,
          driver: "claudeAgent",
          instanceId: "claude-default",
          projectId: "proj-shared",
          profileId: "personal",
          skills: [makeSkill({ slug: "personal-only", title: "Personal Only" })],
        });
        expect(rebuilt.skillsDir).toBe(personalResult.skillsDir);
        expect(yield* fs.exists(plantedPath)).toBe(false);
        expect((yield* fs.lstat(rebuilt.skillsDir)).mode & 0o222).toBe(0);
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
        yield* Effect.addFinalizer(() =>
          unlockSkillSnapshotsDir(stateDir).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ),
        );
        const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-outside-" });

        // 1. Rejects .zxcz-remote placeholder paths outright.
        const placeholderRejection = yield* materializeRemoteProfileSkills({
          stateDir: path.join(stateDir, ".zxcz-remote", "proj-1"),
          driver: "antigravity",
          instanceId: "agy-default",
          projectId: "proj-1",
          profileId: "work",
          skills: [makeSkill()],
        }).pipe(Effect.result);
        expect(placeholderRejection._tag).toBe("Failure");
        if (placeholderRejection._tag === "Failure") {
          expect(placeholderRejection.failure.reason).toBe("placeholder_forbidden");
        }

        // 2. Rejects symlinked snapshots root without following or deleting outside files.
        const symlinkStateDir = yield* fs.makeTempDirectoryScoped({
          prefix: "zxcz-symlink-root-",
        });
        const profilesDir = path.join(symlinkStateDir, "profiles");
        yield* fs.makeDirectory(profilesDir, { recursive: true });
        yield* fs.writeFileString(path.join(outsideDir, "keep.txt"), "do-not-touch");
        yield* fs.symlink(outsideDir, path.join(profilesDir, ROAMING_SKILL_SNAPSHOTS_DIR_NAME));

        const symlinkRejection = yield* materializeRemoteProfileSkills({
          stateDir: symlinkStateDir,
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

        // 4. Rejects symlinked snapshot directory target without mutating outside files.
        const targetSymlinkStateDir = yield* fs.makeTempDirectoryScoped({
          prefix: "zxcz-target-symlink-",
        });
        const sampleSkill = makeSkill({ slug: "skill-link", title: "Skill Link" });
        const expectedFirst = yield* materializeRemoteProfileSkills({
          stateDir,
          profileId: "work",
          skills: [sampleSkill],
        });
        const expectedPaths = resolveImmutableSkillSnapshotPaths(path, {
          stateDir: targetSymlinkStateDir,
          profileId: "work",
          digest: expectedFirst.digest,
        });
        yield* fs.makeDirectory(expectedPaths.snapshotsRoot, { recursive: true });
        yield* fs.symlink(outsideDir, expectedPaths.snapshotDir);

        const targetSymlinkRejection = yield* materializeRemoteProfileSkills({
          stateDir: targetSymlinkStateDir,
          profileId: "work",
          skills: [sampleSkill],
        }).pipe(Effect.result);
        expect(targetSymlinkRejection._tag).toBe("Failure");
        if (targetSymlinkRejection._tag === "Failure") {
          expect(targetSymlinkRejection.failure.reason).toBe("symlink_escape");
        }
        expect(yield* fs.readFileString(path.join(outsideDir, "keep.txt"))).toBe("do-not-touch");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("sanitizeRemoteProfileConfig admits only verified Hub immutable snapshots with zero host MCP servers", () => {
  const validSnapshotDir =
    "/tmp/state/profiles/roaming-skill-snapshots/work-all-0123456789abcdef/skills";
  expect(isImmutableRoamingSkillsSnapshotDir(validSnapshotDir)).toBe(true);
  expect(
    isImmutableRoamingSkillsSnapshotDir("/tmp/state/profiles/personal/roaming/skills-v2-12345678"),
  ).toBe(false);

  // Raw host-local profileConfig with host skillsDir or host MCP servers is rejected fail-closed.
  expect(
    sanitizeRemoteProfileConfig({
      profile: "personal",
      revision: 2,
      personalInstructions: "Host instructions",
      skillsDir: "/tmp/state/profiles/personal/roaming/skills-v2-12345678",
      skills: [
        {
          slug: "host-skill",
          title: "Host Skill",
          description: "",
          skillPath: "/tmp/state/profiles/personal/roaming/skills-v2-12345678/host-skill/SKILL.md",
        },
      ],
      mcpServers: [{ slug: "linear", name: "Linear", url: "https://mcp.linear.app/mcp" }],
    }),
  ).toBeUndefined();

  // Verified immutable Hub snapshot with empty mcpServers is admitted cleanly.
  const admitted = sanitizeRemoteProfileConfig({
    profile: "work",
    revision: 3,
    personalInstructions: "Work instructions",
    skillsDir: validSnapshotDir,
    skills: [
      {
        slug: "work-skill",
        title: "Work Skill",
        description: "Safe",
        skillPath: `${validSnapshotDir}/work-skill/SKILL.md`,
      },
    ],
    mcpServers: [],
  });
  expect(admitted).toBeDefined();
  expect(admitted?.skillsDir).toBe(validSnapshotDir);
  expect(admitted?.mcpServers).toEqual([]);
  expect(admitted?.personalInstructions).toBe("Work instructions");
});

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
