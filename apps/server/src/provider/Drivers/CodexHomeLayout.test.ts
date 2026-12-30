import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CodexSettings, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { defaultProviderContinuationIdentity } from "@t3tools/provider-core/server/driver";
import { decideProviderSessionTransition } from "../../orchestration-v2/ProviderSessionTransitionPolicy.ts";
import { makeClaudeContinuationGroupKey } from "./ClaudeHome.ts";
import {
  codexContinuationIdentity,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePathConflictError,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "./CodexHomeLayout.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
const decodeCodexSettingsValue = Schema.decodeSync(CodexSettings);

const decodeCodexSettings = (input: {
  readonly enabled?: boolean;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly customModels?: readonly string[];
  readonly binaryPath?: string;
}): CodexSettings => decodeCodexSettingsValue(input);

const makeTempDir = Effect.fn("CodexHomeLayout.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("CodexHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  describe("resolveCodexHomeLayout", () => {
    it.effect(
      "isolates shadow-home continuationKey from the shared home and sibling accounts",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHomeA = path.join(shadowRoot, "shadow-a");
          const shadowHomeB = path.join(shadowRoot, "shadow-b");

          const directLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome }),
          );
          const layoutA = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHomeA,
            }),
          );
          const layoutB = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHomeB,
            }),
          );

          expect(layoutA).toMatchObject({
            mode: "authOverlay",
            sharedHomePath: sharedHome,
            effectiveHomePath: shadowHomeA,
            continuationKey: `codex:shadow:${shadowHomeA}`,
          });
          expect(layoutB).toMatchObject({
            mode: "authOverlay",
            sharedHomePath: sharedHome,
            effectiveHomePath: shadowHomeB,
            continuationKey: `codex:shadow:${shadowHomeB}`,
          });
          expect(layoutA.continuationKey).not.toBe(layoutB.continuationKey);
          expect(layoutA.continuationKey).not.toBe(directLayout.continuationKey);
        }),
    );

    it.effect(
      "forces create_with_handoff on cross-account switches across Codex authOverlay, Claude, and Antigravity",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const codexA = codexContinuationIdentity(
            yield* resolveCodexHomeLayout(
              decodeCodexSettings({
                homePath: sharedHome,
                shadowHomePath: path.join(shadowRoot, "acct-a"),
              }),
            ),
          );
          const codexB = codexContinuationIdentity(
            yield* resolveCodexHomeLayout(
              decodeCodexSettings({
                homePath: sharedHome,
                shadowHomePath: path.join(shadowRoot, "acct-b"),
              }),
            ),
          );
          const claudeHomeA = yield* makeTempDir("t3code-claude-a-");
          const claudeHomeB = yield* makeTempDir("t3code-claude-b-");
          const claudeA = {
            driverKind: ProviderDriverKind.make("claudeAgent"),
            continuationKey: yield* makeClaudeContinuationGroupKey({ homePath: claudeHomeA }),
          };
          const claudeB = {
            driverKind: ProviderDriverKind.make("claudeAgent"),
            continuationKey: yield* makeClaudeContinuationGroupKey({ homePath: claudeHomeB }),
          };
          const agyA = defaultProviderContinuationIdentity({
            driverKind: ProviderDriverKind.make("antigravity"),
            instanceId: ProviderInstanceId.make("antigravity"),
          });
          const agyB = defaultProviderContinuationIdentity({
            driverKind: ProviderDriverKind.make("antigravity"),
            instanceId: ProviderInstanceId.make("antigravity_a2"),
          });

          for (const [driver, fromId, toId, fromIdentity, toIdentity, model] of [
            [ProviderDriverKind.make("codex"), "codex-a", "codex-b", codexA, codexB, "gpt-6.2-sol"],
            [
              ProviderDriverKind.make("claudeAgent"),
              "claude-a",
              "claude-b",
              claudeA,
              claudeB,
              "claude-opus-5-5",
            ],
            [
              ProviderDriverKind.make("antigravity"),
              "antigravity",
              "antigravity_a2",
              agyA,
              agyB,
              "gemini-4-neon",
            ],
          ] as const) {
            const transition = decideProviderSessionTransition({
              current: {
                driver,
                continuationIdentity: fromIdentity,
                modelSelection: { instanceId: ProviderInstanceId.make(fromId), model },
                runtimeMode: "full-access",
                interactionMode: "default",
                workspace: "/repo",
              },
              target: {
                available: true,
                driver,
                continuationIdentity: toIdentity,
                modelSelection: { instanceId: ProviderInstanceId.make(toId), model },
                runtimeMode: "full-access",
                interactionMode: "default",
                workspace: "/repo",
              },
            });
            expect(transition).toEqual({ type: "create_with_handoff" });
          }
        }),
    );

    it.effect(
      "keeps continuationKey stable across token refreshes for the same account but changes it when another account logs in",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowHome = yield* makeTempDir("t3code-codex-shadow-relogin-");
          const authPath = path.join(shadowHome, "auth.json");
          const settings = decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          });

          yield* writeTextFile(
            authPath,
            JSON.stringify({
              tokens: {
                account_id: "acct_alpha_001",
                access_token: "access-token-v1",
                refresh_token: "refresh-token-v1",
              },
            }),
          );
          const layoutBeforeRefresh = yield* resolveCodexHomeLayout(settings);
          expect(layoutBeforeRefresh.continuationKey).toMatch(
            new RegExp(
              `^codex:shadow:${shadowHome.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}:acct:[0-9a-f]{16}$`,
            ),
          );

          // Same account after OAuth token rotation must keep the exact same continuationKey.
          yield* writeTextFile(
            authPath,
            JSON.stringify({
              tokens: {
                account_id: "acct_alpha_001",
                access_token: "access-token-v2-rotated",
                refresh_token: "refresh-token-v2-rotated",
              },
            }),
          );
          const layoutAfterRefresh = yield* resolveCodexHomeLayout(settings);
          expect(layoutAfterRefresh.continuationKey).toBe(layoutBeforeRefresh.continuationKey);

          // Logging into a different account in the same shadow directory must change continuationKey and force handoff.
          yield* writeTextFile(
            authPath,
            JSON.stringify({
              tokens: {
                account_id: "acct_beta_002",
                access_token: "access-token-beta",
                refresh_token: "refresh-token-beta",
              },
            }),
          );
          const layoutOtherAccount = yield* resolveCodexHomeLayout(settings);
          expect(layoutOtherAccount.continuationKey).not.toBe(layoutBeforeRefresh.continuationKey);

          const transition = decideProviderSessionTransition({
            current: {
              driver: ProviderDriverKind.make("codex"),
              continuationIdentity: codexContinuationIdentity(layoutBeforeRefresh),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex-shadow"),
                model: "gpt-6.2-sol",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              workspace: "/repo",
            },
            target: {
              available: true,
              driver: ProviderDriverKind.make("codex"),
              continuationIdentity: codexContinuationIdentity(layoutOtherAccount),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex-shadow"),
                model: "gpt-6.2-sol",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              workspace: "/repo",
            },
          });
          expect(transition).toEqual({ type: "create_with_handoff" });
        }),
    );

    it.effect(
      "changes continuationKey when switching JWT user identity within the same Team/Enterprise account_id",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowHome = yield* makeTempDir("t3code-codex-shadow-team-");
          const authPath = path.join(shadowHome, "auth.json");
          const settings = decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          });
          const makeJwt = (payload: Record<string, unknown>) =>
            `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.sig`;

          yield* writeTextFile(
            authPath,
            JSON.stringify({
              tokens: {
                account_id: "org_shared_workspace",
                id_token: makeJwt({ sub: "user_alice", email: "alice@example.com" }),
                access_token: "tok-alice-1",
              },
            }),
          );
          const aliceV1 = yield* resolveCodexHomeLayout(settings);

          // Same workspace + same user with rotated token -> identical continuationKey.
          yield* writeTextFile(
            authPath,
            JSON.stringify({
              tokens: {
                account_id: "org_shared_workspace",
                id_token: makeJwt({ sub: "user_alice", email: "alice@example.com" }),
                access_token: "tok-alice-2-rotated",
              },
            }),
          );
          const aliceV2 = yield* resolveCodexHomeLayout(settings);
          expect(aliceV2.continuationKey).toBe(aliceV1.continuationKey);

          // Same workspace account_id + different member (bob) -> different continuationKey -> create_with_handoff.
          yield* writeTextFile(
            authPath,
            JSON.stringify({
              tokens: {
                account_id: "org_shared_workspace",
                id_token: makeJwt({ sub: "user_bob", email: "bob@example.com" }),
                access_token: "tok-bob-1",
              },
            }),
          );
          const bob = yield* resolveCodexHomeLayout(settings);
          expect(bob.continuationKey).not.toBe(aliceV1.continuationKey);
          const transition = decideProviderSessionTransition({
            current: {
              driver: ProviderDriverKind.make("codex"),
              continuationIdentity: codexContinuationIdentity(aliceV1),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex-team"),
                model: "gpt-6.2-sol",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              workspace: "/repo",
            },
            target: {
              available: true,
              driver: ProviderDriverKind.make("codex"),
              continuationIdentity: codexContinuationIdentity(bob),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex-team"),
                model: "gpt-6.2-sol",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              workspace: "/repo",
            },
          });
          expect(transition).toEqual({ type: "create_with_handoff" });
        }),
    );
  });

  describe("materializeCodexShadowHome", () => {
    it.effect.skipIf(!symlinksSupported)(
      "keeps Finder metadata local across repeated shadow home setup",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowHome = yield* makeTempDir("t3code-codex-shadow-");
          const sharedMetadata = path.join(sharedHome, ".DS_Store");
          const shadowMetadata = path.join(shadowHome, ".DS_Store");

          yield* writeTextFile(sharedMetadata, "shared Finder metadata");
          yield* writeTextFile(shadowMetadata, "shadow Finder metadata");
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.readFileString(shadowMetadata)).toBe("shadow Finder metadata");
          yield* fileSystem.remove(shadowMetadata);
          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.exists(shadowMetadata)).toBe(false);

          yield* writeTextFile(shadowMetadata, "shadow Finder metadata");
          yield* materializeCodexShadowHome(layout);
          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readFileString(sharedMetadata)).toBe("shared Finder metadata");
          expect(yield* fileSystem.readFileString(shadowMetadata)).toBe("shadow Finder metadata");
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"))).toBe(
            '{"shadow":true}\n',
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "sessions"))).toBe(
            path.join(sharedHome, "sessions"),
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "materializes a shadow home with shared state links and private auth",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(
            path.join(sharedHome, "models_cache.json"),
            '{"models":["shared"]}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
          yield* writeTextFile(path.join(sharedHome, "auth.lock"), "");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* writeTextFile(path.join(shadowHome, "auth.lock"), "");
          yield* fileSystem.symlink(
            path.join(sharedHome, "models_cache.json"),
            path.join(shadowHome, "models_cache.json"),
          );

          const sharedId = path.join(sharedHome, "installation_id");
          const shadowId = path.join(shadowHome, "installation_id");
          yield* writeTextFile(sharedId, "fixture-shared");
          yield* fileSystem.symlink(sharedId, shadowId);

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.exists(shadowId)).toBe(false);
          yield* writeTextFile(shadowId, "fixture-private");
          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.readFileString(shadowId)).toBe("fixture-private");
          expect(yield* fileSystem.readFileString(sharedId)).toBe("fixture-shared");

          const sessionsTarget = yield* fileSystem.readLink(path.join(shadowHome, "sessions"));
          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const mcpOauthLocksTarget = yield* fileSystem.readLink(
            path.join(shadowHome, "mcp-oauth-locks"),
          );
          const modelsCacheExists = yield* fileSystem.exists(
            path.join(shadowHome, "models_cache.json"),
          );
          const authLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.json"))
            .pipe(Effect.result);
          const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));
          const authLockLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.lock"))
            .pipe(Effect.result);

          expect(sessionsTarget).toBe(path.join(sharedHome, "sessions"));
          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(mcpOauthLocksTarget).toBe(path.join(sharedHome, "mcp-oauth-locks"));
          expect(modelsCacheExists).toBe(false);
          expect(authLinkResult._tag).toBe("Failure");
          expect(authContents).toContain("shadow");
          expect(authLockLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "replaces a Codex-created local sqlite maintenance lock with the shared lock",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedLock = path.join(sharedHome, ".sqlite-maintenance.lock");
          const shadowLock = path.join(shadowHome, ".sqlite-maintenance.lock");

          yield* writeTextFile(sharedLock, "");
          yield* writeTextFile(shadowLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readLink(shadowLock)).toBe(sharedLock);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "replaces Codex-created local MCP OAuth locks with the shared lock directory",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedLocks = path.join(sharedHome, "mcp-oauth-locks");
          const shadowLocks = path.join(shadowHome, "mcp-oauth-locks");

          yield* writeTextFile(path.join(sharedLocks, "file-store.lock"), "");
          yield* writeTextFile(path.join(shadowLocks, "file-store.lock"), "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const locksTarget = yield* fileSystem.readLink(shadowLocks);
          const sharedLockExists = yield* fileSystem.exists(
            path.join(sharedLocks, "file-store.lock"),
          );

          expect(locksTarget).toBe(sharedLocks);
          expect(sharedLockExists).toBe(true);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "shares local thread writer locks once no writer still holds one",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const shadowLocks = path.join(shadowHome, "thread-writer-locks");
          const threadLock = path.join(shadowLocks, "019a0000-0000-7000-8000-000000000000.lock");

          yield* writeTextFile(path.join(shadowLocks, ".coordination.lock"), "");
          yield* writeTextFile(path.join(shadowLocks, ".DS_Store"), "");
          yield* writeTextFile(threadLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.exists(threadLock)).toBe(true);

          yield* fileSystem.remove(threadLock);
          yield* materializeCodexShadowHome(layout);
          expect(yield* fileSystem.readLink(shadowLocks)).toBe(
            path.join(sharedHome, "thread-writer-locks"),
          );
        }),
    );

    // Windows SQLite names -wal/-shm after the path it opens, not the symlink target, so a
    // linked database gets a second WAL in the shadow home and two writers corrupt it.
    it.effect.skipIf(!symlinksSupported)(
      "does not give the shadow home a second path to a shared SQLite database",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite"), "");
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite"), "");
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite-wal"), "");
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite-shm"), "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const linkedSqliteEntries: Array<string> = [];
          for (const entryName of yield* fileSystem.readDirectory(shadowHome)) {
            if (!/\.sqlite(-wal|-shm|-journal)?$/i.test(entryName)) continue;
            const link = yield* fileSystem
              .readLink(path.join(shadowHome, entryName))
              .pipe(Effect.result);
            if (link._tag === "Success") linkedSqliteEntries.push(entryName);
          }

          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(sharedHome, "config.toml"),
          );
          expect(linkedSqliteEntries.sort()).toEqual([]);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "drops old SQLite links and points the shadow at the shared databases",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite"), "");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* fileSystem.symlink(
            path.join(sharedHome, "state_5.sqlite"),
            path.join(shadowHome, "state_5.sqlite"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.exists(path.join(shadowHome, "state_5.sqlite"))).toBe(false);
          expect(withCodexSqliteHome(layout, {}).CODEX_SQLITE_HOME).toBe(sharedHome);
          expect(
            withCodexSqliteHome(layout, { CODEX_SQLITE_HOME: "/custom" }).CODEX_SQLITE_HOME,
          ).toBe("/custom");
          const direct = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome }),
          );
          expect(withCodexSqliteHome(direct, {}).CODEX_SQLITE_HOME).toBeUndefined();
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "accepts Codex-created shadow-local runtime directories",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "log"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "memories"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "tmp"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* fileSystem.makeDirectory(path.join(shadowHome, "log"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "memories"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "tmp"), { recursive: true });

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const logLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "log"))
            .pipe(Effect.result);
          const memoriesLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "memories"))
            .pipe(Effect.result);
          const tmpLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "tmp"))
            .pipe(Effect.result);

          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(logLinkResult._tag).toBe("Failure");
          expect(memoriesLinkResult._tag).toBe("Failure");
          expect(tmpLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect("rejects shadow homes that point at the shared home", () =>
      Effect.gen(function* () {
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: sharedHome,
          }),
        );

        const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

        expect(error).toBeInstanceOf(CodexShadowHomePathConflictError);
        expect(error).toMatchObject({
          sharedHomePath: sharedHome,
          effectiveHomePath: sharedHome,
        });
        expect(error.message).toBe(
          `Codex shadow home path '${sharedHome}' must be different from the shared home path '${sharedHome}'.`,
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects shared entries that already exist in the shadow home as real files",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "local"\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

          expect(error).toBeInstanceOf(CodexShadowHomeEntryConflictError);
          expect(error).toMatchObject({
            sharedHomePath: sharedHome,
            effectiveHomePath: shadowHome,
            entryName: "config.toml",
            linkPath: path.join(shadowHome, "config.toml"),
            targetPath: path.join(sharedHome, "config.toml"),
          });
          expect(error.message).toBe(
            `Cannot create Codex shadow home entry 'config.toml' because '${path.join(shadowHome, "config.toml")}' already exists and is not a symlink.`,
          );
        }),
    );
  });
});
