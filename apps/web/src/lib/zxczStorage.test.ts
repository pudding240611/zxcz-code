import { describe, expect, it, vi } from "vite-plus/test";

import { readIssueListPreferences } from "../components/issue/issueListPreferences";
import { readPullRequestListPreferences } from "../components/pullRequest/pullRequestListPreferences";
import {
  createMigratedZustandStorage,
  matchesStorageKey,
  readMigratedStorageValue,
  removeMigratedStorageValue,
  writeMigratedStorageValue,
} from "./zxczStorage";

function createTestStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const ops: string[] = [];
  return {
    map,
    ops,
    getItem: (key: string) => (ops.push(`get:${key}`), map.get(key) ?? null),
    setItem: (key: string, value: string) => void (ops.push(`set:${key}`), map.set(key, value)),
    removeItem: (key: string) => void (ops.push(`remove:${key}`), map.delete(key)),
  };
}

describe("zxczStorage", () => {
  it("reads only the zxcz:* key and ignores legacy t3code:* keys", () => {
    const storage = createTestStorage({ "t3code:theme": "dark" });
    expect(readMigratedStorageValue(storage, "zxcz:theme")).toBeNull();
    expect(storage.map.get("t3code:theme")).toBe("dark");
    expect(storage.ops).toEqual(["get:zxcz:theme"]);
  });

  it("reads, writes, removes, and matches only the requested key", () => {
    const storage = createTestStorage({ "zxcz:theme": "light", "t3code:theme": "dark" });
    expect(matchesStorageKey("zxcz:theme", "zxcz:theme")).toBe(true);
    expect(matchesStorageKey("t3code:theme", "zxcz:theme")).toBe(false);
    expect(readMigratedStorageValue(storage, "zxcz:theme")).toBe("light");

    writeMigratedStorageValue(storage, "zxcz:theme", "dark");
    expect(storage.map.get("zxcz:theme")).toBe("dark");

    removeMigratedStorageValue(storage, "zxcz:theme");
    expect(storage.map.has("zxcz:theme")).toBe(false);
    expect(storage.map.get("t3code:theme")).toBe("dark");
  });

  it("creates a Zustand adapter that reads and writes zxcz:* keys directly", () => {
    const raw = createTestStorage({ "t3code:diff-panel-state:v1": '{"version":2}' });
    const zustandStorage = createMigratedZustandStorage(raw);
    expect(zustandStorage.getItem("zxcz:diff-panel-state:v1")).toBeNull();
    zustandStorage.setItem("zxcz:diff-panel-state:v1", '{"version":3}');
    expect(zustandStorage.getItem("zxcz:diff-panel-state:v1")).toBe('{"version":3}');
    zustandStorage.removeItem("zxcz:diff-panel-state:v1");
    expect(zustandStorage.getItem("zxcz:diff-panel-state:v1")).toBeNull();
  });

  it("migrates legacy t3.* and t3:* keys in place on first read", () => {
    const storage = createTestStorage({
      "t3.pullRequests.preferences": '{"sort":"updated"}',
      "t3.pullRequests.listScope:repo-1": '{"items":[]}',
      "t3:guest-awaiting-rows": '["row-1"]',
    });

    expect(readMigratedStorageValue(storage, "zxcz.pullRequests.preferences")).toBe(
      '{"sort":"updated"}',
    );
    expect(storage.map.get("zxcz.pullRequests.preferences")).toBe('{"sort":"updated"}');
    expect(storage.map.has("t3.pullRequests.preferences")).toBe(false);

    expect(readMigratedStorageValue(storage, "zxcz.pullRequests.listScope:repo-1")).toBe(
      '{"items":[]}',
    );
    expect(storage.map.get("zxcz.pullRequests.listScope:repo-1")).toBe('{"items":[]}');
    expect(storage.map.has("t3.pullRequests.listScope:repo-1")).toBe(false);

    expect(readMigratedStorageValue(storage, "zxcz:guest-awaiting-rows")).toBe('["row-1"]');
    expect(storage.map.get("zxcz:guest-awaiting-rows")).toBe('["row-1"]');
    expect(storage.map.has("t3:guest-awaiting-rows")).toBe(false);
  });

  it("prefers existing zxcz.* value over legacy t3.* value and removes both on delete", () => {
    const storage = createTestStorage({
      "zxcz.issues.preferences": '{"sort":"newest"}',
      "t3.issues.preferences": '{"sort":"oldest"}',
    });

    expect(readMigratedStorageValue(storage, "zxcz.issues.preferences")).toBe('{"sort":"newest"}');
    expect(matchesStorageKey("t3.issues.preferences", "zxcz.issues.preferences")).toBe(true);

    removeMigratedStorageValue(storage, "zxcz.issues.preferences");
    expect(storage.map.has("zxcz.issues.preferences")).toBe(false);
    expect(storage.map.has("t3.issues.preferences")).toBe(false);
  });

  it("recovers legacy t3.* preferences through real pull-request and issue readers", () => {
    const prStorage = createTestStorage({
      "t3.pullRequests.preferences": JSON.stringify({
        involvement: "authored",
        state: "closed",
        sort: "updated",
      }),
    });
    expect(readPullRequestListPreferences(prStorage)).toEqual({
      involvement: "authored",
      state: "closed",
      sort: "updated",
    });
    expect(prStorage.map.has("zxcz.pullRequests.preferences")).toBe(true);
    expect(prStorage.map.has("t3.pullRequests.preferences")).toBe(false);

    const issueStorage = createTestStorage({
      "t3.issues.preferences": JSON.stringify({
        who: "assigned",
        status: "closed",
        q: "regression",
      }),
    });
    vi.stubGlobal("window", { localStorage: issueStorage });
    try {
      expect(readIssueListPreferences()).toEqual({
        who: "assigned",
        status: "closed",
        q: "regression",
      });
      expect(issueStorage.map.has("zxcz.issues.preferences")).toBe(true);
      expect(issueStorage.map.has("t3.issues.preferences")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
