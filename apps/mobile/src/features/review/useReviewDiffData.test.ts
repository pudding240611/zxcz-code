import { describe, expect, it } from "vite-plus/test";
import { buildMobileReviewFilePatchRequest } from "./reviewPatchRequest";

describe("buildMobileReviewFilePatchRequest", () => {
  it("forwards lazySource.diffHash as completionToken for Phase 2 remote diff hydration", () => {
    const req = buildMobileReviewFilePatchRequest(
      "/workspace/.zxcz-remote/proj-1",
      {
        kind: "working-tree",
        baseRef: "HEAD",
        diffHash: "abc123@snap:eyJraW5kIjoid29ya3NwYWNlIn0",
      },
      {
        path: "src/app.ts",
        previousPath: null,
        changeType: "change",
        additions: 4,
        deletions: 1,
      },
    );

    expect(req).toEqual({
      cwd: "/workspace/.zxcz-remote/proj-1",
      baseRef: "HEAD",
      completionToken: "abc123@snap:eyJraW5kIjoid29ya3NwYWNlIn0",
      file: {
        path: "src/app.ts",
        previousPath: null,
        changeType: "change",
        sourceKind: "working-tree",
      },
    });
  });
});
