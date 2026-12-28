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
  it("copies keys into an empty profile, except per-install, resume, and legacy t3code keys", () => {
    const storage = memoryStorage();
    mergeLegacyLocalStorage(storage, {
      "zxcz:theme": "dark",
      "zxcz:prompt-stash:v2": stash("a"),
      "zxcz:composer-drafts:v1": drafts(9, "env:draft", "saved draft"),
      "t3.backgroundActivity.clientId": "v1-client",
      "zxcz:analytics-device-id": "device-1",
      "zxcz:snap-shot-setup-resume:v1": "skip-me",
      "t3code:theme": "light",
      "t3code:snap-shot-setup-resume:v1": "legacy-resume",
      "t3code.fileExplorerWidth": "300",
    });
    assert.equal(storage.getItem("zxcz:theme"), "dark");
    assert.equal(storage.getItem("zxcz:prompt-stash:v2"), stash("a"));
    assert.equal(storage.getItem("zxcz:composer-drafts:v1"), drafts(9, "env:draft", "saved draft"));
    assert.equal(storage.getItem("t3.backgroundActivity.clientId"), null);
    assert.equal(storage.getItem("zxcz:analytics-device-id"), null);
    assert.equal(storage.getItem("zxcz:snap-shot-setup-resume:v1"), null);
    assert.equal(storage.getItem("t3code:theme"), null);
    assert.equal(storage.getItem("t3code:snap-shot-setup-resume:v1"), null);
    assert.equal(storage.getItem("t3code.fileExplorerWidth"), null);
  });

  it("keeps existing values for plain keys", () => {
    const storage = memoryStorage({ "zxcz:theme": "light" });
    mergeLegacyLocalStorage(storage, { "zxcz:theme": "dark" });
    assert.equal(storage.getItem("zxcz:theme"), "light");
  });

  it("appends imported stash entries after existing ones without duplicating ids", () => {
    const storage = memoryStorage({ "zxcz:prompt-stash:v2": stash("new", "shared") });
    mergeLegacyLocalStorage(storage, { "zxcz:prompt-stash:v2": stash("shared", "old") });
    const ids = JSON.parse(storage.getItem("zxcz:prompt-stash:v2")!).state.entries.map(
      (entry: { id: string }) => entry.id,
    );
    assert.deepStrictEqual(ids, ["new", "shared", "old"]);
  });

  it("adds imported drafts for other threads and keeps existing drafts for the same thread", () => {
    const storage = memoryStorage({
      "zxcz:composer-drafts:v1": drafts(9, "env:shared", "v2 text"),
    });
    const legacy = JSON.parse(drafts(9, "env:shared", "v1 text"));
    legacy.state.draftsByThreadKey["env:old"] = { prompt: "v1 only" };
    mergeLegacyLocalStorage(storage, { "zxcz:composer-drafts:v1": JSON.stringify(legacy) });
    const merged = JSON.parse(storage.getItem("zxcz:composer-drafts:v1")!);
    assert.equal(merged.state.draftsByThreadKey["env:shared"].prompt, "v2 text");
    assert.equal(merged.state.draftsByThreadKey["env:old"].prompt, "v1 only");
  });

  it("leaves drafts alone when the stored shapes differ in version", () => {
    const current = drafts(10, "env:a", "v2");
    const storage = memoryStorage({ "zxcz:composer-drafts:v1": current });
    mergeLegacyLocalStorage(storage, { "zxcz:composer-drafts:v1": drafts(9, "env:b", "v1") });
    assert.equal(storage.getItem("zxcz:composer-drafts:v1"), current);
  });

  it("caps the merged stash at the store's entry limit, dropping the oldest imported entries", () => {
    const v2Ids = Array.from({ length: 15 }, (_, index) => `v2-${index}`);
    const v1Ids = Array.from({ length: 10 }, (_, index) => `v1-${index}`);
    const storage = memoryStorage({ "zxcz:prompt-stash:v2": stash(...v2Ids) });
    mergeLegacyLocalStorage(storage, { "zxcz:prompt-stash:v2": stash(...v1Ids) });
    const ids = JSON.parse(storage.getItem("zxcz:prompt-stash:v2")!).state.entries.map(
      (entry: { id: string }) => entry.id,
    );
    assert.deepStrictEqual(ids, [...v2Ids, ...v1Ids.slice(0, 5)]);
  });

  it("keeps importing other keys after one write fails, and reports the failure", () => {
    const storage = memoryStorage();
    const setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (key === "zxcz:theme") throw new DOMException("full", "QuotaExceededError");
      setItem(key, value);
    };
    const complete = mergeLegacyLocalStorage(storage, {
      "zxcz:theme": "dark",
      "zxcz:last-editor": "zed",
    });
    assert.equal(storage.getItem("zxcz:last-editor"), "zed");
    assert.isFalse(complete);
  });
});
