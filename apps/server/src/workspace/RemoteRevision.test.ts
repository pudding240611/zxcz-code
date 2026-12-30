import { describe, expect, it } from "@effect/vitest";
import { assertUnambiguousJson, parseWorkspaceJson } from "./RemoteRevision.ts";

describe("RemoteRevision JSON ambiguity pre-scanner", () => {
  it("accepts unambiguous valid JSON", () => {
    const parsed = parseWorkspaceJson('{"path":"a.ts","read_revision":42,"nested":{"ok":true}}');
    expect(parsed).toEqual({ path: "a.ts", read_revision: 42, nested: { ok: true } });
  });

  it("rejects exact duplicate object keys", () => {
    expect(() => parseWorkspaceJson('{"a":1,"a":2}')).toThrow(/duplicate/i);
  });

  it("rejects case-folded duplicate object keys", () => {
    expect(() => parseWorkspaceJson('{"Path":"a.ts","path":"b.ts"}')).toThrow(/duplicate/i);
  });

  it("rejects NUL bytes in object keys", () => {
    expect(() => assertUnambiguousJson('{"a\\u0000b":1}')).toThrow(/NUL/i);
  });

  it("allows same key names in distinct sibling objects", () => {
    expect(parseWorkspaceJson('[{"a":1},{"a":2}]')).toEqual([{ a: 1 }, { a: 2 }]);
  });
});
