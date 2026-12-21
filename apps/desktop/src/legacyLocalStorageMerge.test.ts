import { assert, describe, it } from "@effect/vitest";

import { mergeLegacyLocalStorage } from "./legacyLocalStorageMerge.ts";

const memoryStorage = (initial: Record<string, string> = {}) => {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
};

const stash = (...ids: string[]) =>
  JSON.stringify({
    version: 2,
    state: { entries: ids.map((id) => ({ id, prompt: `prompt ${id}` })) },
  });

const drafts = (version: number, threadKey: string, prompt: string) =>
  JSON.stringify({
    version,
    state: {
      draftsByThreadKey: { [threadKey]: { prompt } },
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    },
  });

describe("mergeLegacyLocalStorage", () => {
  it("copies V1 keys into an empty profile, except the per-install client id", () => {
    const storage = memoryStorage();
    mergeLegacyLocalStorage(storage, {
      "t3code:theme": "dark",
      "t3code:prompt-stash:v2": stash("a"),
      "t3.backgroundActivity.clientId": "v1-client",
    });
    assert.equal(storage.getItem("t3code:theme"), "dark");
    assert.equal(storage.getItem("t3code:prompt-stash:v2"), stash("a"));
    assert.equal(storage.getItem("t3.backgroundActivity.clientId"), null);
  });

  it("keeps V2 values for plain keys", () => {
    const storage = memoryStorage({ "t3code:theme": "light" });
    mergeLegacyLocalStorage(storage, { "t3code:theme": "dark" });
    assert.equal(storage.getItem("t3code:theme"), "light");
  });

  it("appends V1 stash entries after V2's without duplicating ids", () => {
    const storage = memoryStorage({ "t3code:prompt-stash:v2": stash("new", "shared") });
    mergeLegacyLocalStorage(storage, { "t3code:prompt-stash:v2": stash("shared", "old") });
    const ids = JSON.parse(storage.getItem("t3code:prompt-stash:v2")!).state.entries.map(
      (entry: { id: string }) => entry.id,
    );
    assert.deepStrictEqual(ids, ["new", "shared", "old"]);
  });

  it("adds V1 drafts for other threads and keeps V2's draft for the same thread", () => {
    const storage = memoryStorage({
      "t3code:composer-drafts:v1": drafts(9, "env:shared", "v2 text"),
    });
    const legacy = JSON.parse(drafts(9, "env:shared", "v1 text"));
    legacy.state.draftsByThreadKey["env:old"] = { prompt: "v1 only" };
    mergeLegacyLocalStorage(storage, { "t3code:composer-drafts:v1": JSON.stringify(legacy) });
    const merged = JSON.parse(storage.getItem("t3code:composer-drafts:v1")!);
    assert.equal(merged.state.draftsByThreadKey["env:shared"].prompt, "v2 text");
    assert.equal(merged.state.draftsByThreadKey["env:old"].prompt, "v1 only");
  });

  it("leaves V2 drafts alone when the stored shapes differ in version", () => {
    const current = drafts(10, "env:a", "v2");
    const storage = memoryStorage({ "t3code:composer-drafts:v1": current });
    mergeLegacyLocalStorage(storage, { "t3code:composer-drafts:v1": drafts(9, "env:b", "v1") });
    assert.equal(storage.getItem("t3code:composer-drafts:v1"), current);
  });

  it("caps the merged stash at the store's entry limit, dropping the oldest V1 entries", () => {
    const v2Ids = Array.from({ length: 15 }, (_, index) => `v2-${index}`);
    const v1Ids = Array.from({ length: 10 }, (_, index) => `v1-${index}`);
    const storage = memoryStorage({ "t3code:prompt-stash:v2": stash(...v2Ids) });
    mergeLegacyLocalStorage(storage, { "t3code:prompt-stash:v2": stash(...v1Ids) });
    const ids = JSON.parse(storage.getItem("t3code:prompt-stash:v2")!).state.entries.map(
      (entry: { id: string }) => entry.id,
    );
    assert.deepStrictEqual(ids, [...v2Ids, ...v1Ids.slice(0, 5)]);
  });

  it("keeps importing other keys after one write fails, and reports the failure", () => {
    const storage = memoryStorage();
    const setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === "t3code:theme") throw new DOMException("full", "QuotaExceededError");
      setItem(key, value);
    };
    const complete = mergeLegacyLocalStorage(storage, {
      "t3code:theme": "dark",
      "t3code:last-editor": "zed",
    });
    assert.equal(storage.getItem("t3code:last-editor"), "zed");
    assert.isFalse(complete);
  });

  it("merges legacy t3code:* stash and drafts into migrated zxcz:* keys and keeps zxcz:* plain values", () => {
    const storage = memoryStorage({
      "zxcz:theme": "light",
      "zxcz:prompt-stash:v2": stash("new", "shared"),
      "zxcz:composer-drafts:v1": drafts(9, "env:shared", "zxcz text"),
    });
    const legacyDrafts = JSON.parse(drafts(9, "env:shared", "legacy text"));
    legacyDrafts.state.draftsByThreadKey["env:old"] = { prompt: "legacy only" };

    mergeLegacyLocalStorage(storage, {
      "t3code:theme": "dark",
      "t3code:prompt-stash:v2": stash("shared", "old"),
      "t3code:composer-drafts:v1": JSON.stringify(legacyDrafts),
      "zxcz:snap-shot-setup-resume:v1": "skip-me",
    });

    assert.equal(storage.getItem("zxcz:theme"), "light");
    assert.equal(storage.getItem("t3code:theme"), null);
    assert.equal(storage.getItem("zxcz:snap-shot-setup-resume:v1"), null);
    const stashIds = JSON.parse(storage.getItem("zxcz:prompt-stash:v2")!).state.entries.map(
      (entry: { id: string }) => entry.id,
    );
    assert.deepStrictEqual(stashIds, ["new", "shared", "old"]);
    const mergedDrafts = JSON.parse(storage.getItem("zxcz:composer-drafts:v1")!);
    assert.equal(mergedDrafts.state.draftsByThreadKey["env:shared"].prompt, "zxcz text");
    assert.equal(mergedDrafts.state.draftsByThreadKey["env:old"].prompt, "legacy only");
  });

  it("promotes imported zxcz:* values over stale target t3code:* values without losing mergeable items", () => {
    const staleTargetDrafts = JSON.parse(drafts(9, "env:shared", "stale target"));
    staleTargetDrafts.state.draftsByThreadKey["env:target-only"] = { prompt: "target only" };
    const importedDrafts = JSON.parse(drafts(9, "env:shared", "fresh zxcz"));
    importedDrafts.state.draftsByThreadKey["env:imported-only"] = { prompt: "imported only" };

    const storage = memoryStorage({
      "t3code:theme": "light",
      "t3code:prompt-stash:v2": stash("shared", "target-old"),
      "t3code:composer-drafts:v1": JSON.stringify(staleTargetDrafts),
    });

    const complete = mergeLegacyLocalStorage(storage, {
      "zxcz:theme": "dark",
      "zxcz:prompt-stash:v2": stash("imported-new", "shared"),
      "zxcz:composer-drafts:v1": JSON.stringify(importedDrafts),
    });

    assert.isTrue(complete);
    assert.equal(storage.getItem("zxcz:theme"), "dark");
    assert.equal(storage.getItem("t3code:theme"), null);

    const stashIds = JSON.parse(storage.getItem("zxcz:prompt-stash:v2")!).state.entries.map(
      (entry: { id: string }) => entry.id,
    );
    assert.deepStrictEqual(stashIds, ["imported-new", "shared", "target-old"]);
    assert.equal(storage.getItem("t3code:prompt-stash:v2"), null);

    const mergedDrafts = JSON.parse(storage.getItem("zxcz:composer-drafts:v1")!);
    assert.equal(mergedDrafts.state.draftsByThreadKey["env:shared"].prompt, "fresh zxcz");
    assert.equal(mergedDrafts.state.draftsByThreadKey["env:imported-only"].prompt, "imported only");
    assert.equal(mergedDrafts.state.draftsByThreadKey["env:target-only"].prompt, "target only");
    assert.equal(storage.getItem("t3code:composer-drafts:v1"), null);
  });

  it("keeps existing target zxcz:* plain values and preserves stale target t3code:* on quota failure", () => {
    const storage = memoryStorage({
      "zxcz:theme": "current-zxcz",
      "t3code:last-editor": "vscode",
    });
    const setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === "zxcz:last-editor") throw new DOMException("full", "QuotaExceededError");
      setItem(key, value);
    };

    const complete = mergeLegacyLocalStorage(storage, {
      "zxcz:theme": "imported-zxcz",
      "zxcz:last-editor": "zed",
    });

    assert.isFalse(complete);
    assert.equal(storage.getItem("zxcz:theme"), "current-zxcz");
    assert.equal(storage.getItem("zxcz:last-editor"), null);
    assert.equal(storage.getItem("t3code:last-editor"), "vscode");
  });

  it.each([
    ["t3code-first", true],
    ["zxcz-first", false],
  ] as const)(
    "prefers zxcz:* and merges cleanly when imported snapshot contains both prefixes (%s)",
    (_label, legacyFirst) => {
      const legacyDrafts = JSON.parse(drafts(9, "env:shared", "legacy draft"));
      legacyDrafts.state.draftsByThreadKey["env:legacy-only"] = { prompt: "legacy only" };
      const zxczDrafts = JSON.parse(drafts(9, "env:shared", "zxcz draft"));
      zxczDrafts.state.draftsByThreadKey["env:zxcz-only"] = { prompt: "zxcz only" };

      const entries: Array<[string, string]> = legacyFirst
        ? [
            ["t3code:theme", "light"],
            ["zxcz:theme", "dark"],
            ["t3code:last-editor", "vscode"],
            ["zxcz:last-editor", "zed"],
            ["t3code:prompt-stash:v2", stash("shared", "legacy-old")],
            ["zxcz:prompt-stash:v2", stash("zxcz-new", "shared")],
            ["t3code:composer-drafts:v1", JSON.stringify(legacyDrafts)],
            ["zxcz:composer-drafts:v1", JSON.stringify(zxczDrafts)],
          ]
        : [
            ["zxcz:theme", "dark"],
            ["t3code:theme", "light"],
            ["zxcz:last-editor", "zed"],
            ["t3code:last-editor", "vscode"],
            ["zxcz:prompt-stash:v2", stash("zxcz-new", "shared")],
            ["t3code:prompt-stash:v2", stash("shared", "legacy-old")],
            ["zxcz:composer-drafts:v1", JSON.stringify(zxczDrafts)],
            ["t3code:composer-drafts:v1", JSON.stringify(legacyDrafts)],
          ];

      const storage = memoryStorage({ "t3code:theme": "stale-target" });
      mergeLegacyLocalStorage(storage, Object.fromEntries(entries));

      assert.equal(storage.getItem("zxcz:theme"), "dark");
      assert.equal(storage.getItem("t3code:theme"), null);
      assert.equal(storage.getItem("zxcz:last-editor"), "zed");
      assert.equal(storage.getItem("t3code:last-editor"), null);

      const stashIds = JSON.parse(storage.getItem("zxcz:prompt-stash:v2")!).state.entries.map(
        (entry: { id: string }) => entry.id,
      );
      assert.deepStrictEqual(stashIds, ["zxcz-new", "shared", "legacy-old"]);
      assert.equal(storage.getItem("t3code:prompt-stash:v2"), null);

      const mergedDrafts = JSON.parse(storage.getItem("zxcz:composer-drafts:v1")!);
      assert.equal(mergedDrafts.state.draftsByThreadKey["env:shared"].prompt, "zxcz draft");
      assert.equal(mergedDrafts.state.draftsByThreadKey["env:zxcz-only"].prompt, "zxcz only");
      assert.equal(mergedDrafts.state.draftsByThreadKey["env:legacy-only"].prompt, "legacy only");
      assert.equal(storage.getItem("t3code:composer-drafts:v1"), null);
    },
  );

  it("preserves stale target t3code:* mergeable data when imported zxcz:* has an incompatible version", () => {
    const staleDrafts = drafts(8, "env:target-only", "keep target draft");
    const incompatibleImported = drafts(9, "env:imported-only", "newer imported draft");
    const staleStash = JSON.stringify({ version: 1, state: { entries: [{ id: "target-stash" }] } });
    const incompatibleStash = stash("imported-stash");

    const storage = memoryStorage({
      "t3code:composer-drafts:v1": staleDrafts,
      "t3code:prompt-stash:v2": staleStash,
    });

    const complete = mergeLegacyLocalStorage(storage, {
      "zxcz:composer-drafts:v1": incompatibleImported,
      "zxcz:prompt-stash:v2": incompatibleStash,
    });

    assert.isTrue(complete);
    assert.equal(storage.getItem("t3code:composer-drafts:v1"), staleDrafts);
    assert.equal(storage.getItem("zxcz:composer-drafts:v1"), null);
    assert.equal(storage.getItem("t3code:prompt-stash:v2"), staleStash);
    assert.equal(storage.getItem("zxcz:prompt-stash:v2"), null);
  });
});
