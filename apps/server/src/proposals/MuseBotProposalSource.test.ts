import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import * as MuseBotProposalSource from "./MuseBotProposalSource.ts";
import * as OptimizationProposals from "./OptimizationProposals.ts";
import { layerCollector, projectId } from "./OptimizationProposals.testkit.ts";

const mockCli = (feed: string, history: string) => `#!/bin/sh
[ "$MUSE_NO_AUTO_LOGIN" = 1 ] && [ "$1" = --no-auto-login ] || exit 42
[ "$MUSE_COOKIES" = "/fixture/muse cookies" ] && [ "$MUSE_VM_ID" = "fixture-vm" ] || exit 43
shift
case "$*" in
  ideas) printf '%s' '[{"id":"idea-1","title":"Share compiled output","section":"Weekly"},{"title":"missing an id"}]' ;;
  goals) printf '%s' '[{"id":17,"title":"Simplify tests","status":"active","subtitle":"Use a single fixture."}]' ;;
  "feed --limit 5") ${feed} ;;
  "history --thread chat-14 --limit 5") printf '%s' '${history}' ;;
  *) exit 44 ;;
esac
`;

const firstHistory = JSON.stringify([
  { seq: 10, role: "user", text: "Please review." },
  {
    seq: 11,
    message_id: "msg-1",
    role: "assistant",
    text: "Deduplicate test work\nAdd build caching.",
  },
  { seq: 12, role: "assistant", text: "Trim the test fixture" },
]);
const firstFeed = `printf '%s' '[{"id":"unit-1","title":"Use incremental checks","date":"2026-12-02","edition":"daily"}]'`;

const layerHarness = MuseBotProposalSource.layer.pipe(
  Layer.provideMerge(layerCollector),
  Layer.provide(ProcessRunner.layer),
  Layer.provideMerge(NodeServices.layer),
);

const fixture = Effect.fn("museFixture")(function* (feed = firstFeed, history = firstHistory) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-muse-source-" });
  const binaryPath = path.join(root, "muse-bot");
  yield* fileSystem.writeFileString(binaryPath, mockCli(feed, history));
  yield* fileSystem.chmod(binaryPath, 0o700);
  return {
    projectId,
    binaryPath,
    cookiesPath: "/fixture/muse cookies",
    vmId: "fixture-vm",
    threadId: "chat-14",
    limit: 5,
  };
});

it.effect("collects the four allowlisted Muse reads and deduplicates a re-pull", () =>
  Effect.gen(function* () {
    const source = yield* MuseBotProposalSource.MuseBotProposalSource;
    const collector = yield* OptimizationProposals.OptimizationProposals;
    const input = {
      ...(yield* fixture()),
      sources: ["ideas", "goals", "feed", "history"],
    } as const;
    const first = yield* source.pull(input);
    assert.isFalse(first.authRequired);
    assert.deepStrictEqual(first.sources, {
      ideas: { inserted: 1, duplicate: 0, skipped: 1, failed: 0 },
      goals: { inserted: 1, duplicate: 0, skipped: 0, failed: 0 },
      feed: { inserted: 1, duplicate: 0, skipped: 0, failed: 0 },
      history: { inserted: 2, duplicate: 0, skipped: 1, failed: 0 },
    });
    const second = yield* source.pull(input);
    assert.deepStrictEqual(second.sources.history, {
      inserted: 0,
      duplicate: 2,
      skipped: 1,
      failed: 0,
    });
    assert.strictEqual(second.sources.ideas?.duplicate, 1);
    const { proposals } = yield* collector.list({ projectId });
    const details = yield* Effect.forEach(proposals, (row) =>
      collector.get({ projectId, proposalId: row.id }),
    );
    assert.sameMembers(
      details.flatMap((row) => row.provenance.map((observation) => observation.externalId)),
      ["idea:idea-1", "goal:17", "feed:unit-1", "history:chat-14:msg-1", "history:chat-14:12"],
    );
    assert.strictEqual(
      details.find((row) => row.title === "Simplify tests")?.provenance[0]?.sourceStatus,
      "active",
    );
    assert.strictEqual(
      details.find((row) => row.title === "Share compiled output")?.provenance[0]?.sourceLabel,
      "Weekly",
    );
  }).pipe(Effect.scoped, Effect.provide(layerHarness)),
);

it.effect(
  "reports auth and partial command failures without returning stderr or blocking other sources",
  () =>
    Effect.gen(function* () {
      const source = yield* MuseBotProposalSource.MuseBotProposalSource;
      const input = yield* fixture("printf 'sensitive fixture stderr' >&2; exit 3");
      const auth = yield* source.pull({ ...input, sources: ["feed", "ideas"] });
      assert.isTrue(auth.authRequired);
      assert.deepStrictEqual(auth.sources.feed, {
        inserted: 0,
        duplicate: 0,
        skipped: 0,
        failed: 1,
        error: "auth_required",
      });
      assert.strictEqual(auth.sources.ideas?.inserted, 1);
      assert.notInclude(JSON.stringify(auth), "sensitive fixture stderr");

      const failed = yield* source.pull({
        ...(yield* fixture("exit 1")),
        sources: ["feed", "goals"],
      });
      assert.isFalse(failed.authRequired);
      assert.strictEqual(failed.sources.feed?.error, "unavailable");
      assert.strictEqual(failed.sources.goals?.inserted, 1);
    }).pipe(Effect.scoped, Effect.provide(layerHarness)),
);

it.effect(
  "requires opt-in history and reports when the newest page no longer covers the cursor",
  () =>
    Effect.gen(function* () {
      const source = yield* MuseBotProposalSource.MuseBotProposalSource;
      const { threadId, ...input } = yield* fixture();
      const missing = yield* source.pull({ ...input, sources: ["history"] });
      assert.strictEqual(missing.sources.history?.error, "thread_required");
      const rejected = yield* Effect.flip(
        source.pull({ ...input, threadId: "--raw", sources: ["history"] }),
      );
      assert.strictEqual(rejected.reason, "invalid_input");
      yield* source.pull({ ...input, threadId, sources: ["history"] });

      const latest = yield* fixture(
        firstFeed,
        JSON.stringify([{ seq: 25, role: "assistant", text: "A later proposal" }]),
      );
      const result = yield* source.pull({ ...latest, sources: ["history"] });
      assert.isTrue(result.sources.history?.historyGap);
      assert.strictEqual(result.sources.history?.inserted, 1);
    }).pipe(Effect.scoped, Effect.provide(layerHarness)),
);

it.effect(
  "prefers ZXCZ_MUSE_BOT_BINARY over T3CODE_MUSE_BOT_BINARY and falls back when blank",
  () =>
    Effect.gen(function* () {
      const { binaryPath, ...baseInput } = yield* fixture();
      const pullWithEnv = (env: Record<string, string>) =>
        MuseBotProposalSource.MuseBotProposalSource.use((source) =>
          source.pull({ ...baseInput, sources: ["ideas"] }),
        ).pipe(
          Effect.provide(
            layerHarness.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
          ),
        );

      assert.strictEqual(
        (yield* pullWithEnv({
          ZXCZ_MUSE_BOT_BINARY: binaryPath,
          T3CODE_MUSE_BOT_BINARY: "/no/bin",
        })).sources.ideas?.inserted,
        1,
      );
      assert.strictEqual(
        (yield* pullWithEnv({ ZXCZ_MUSE_BOT_BINARY: "  ", T3CODE_MUSE_BOT_BINARY: binaryPath }))
          .sources.ideas?.inserted,
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
