import { describe, expect, it } from "vite-plus/test";

import { isRemoteWorkspacePlaceholderPath } from "./remoteWorkspacePath";

describe("isRemoteWorkspacePlaceholderPath", () => {
  it("detects .zxcz-remote path segments across POSIX and Windows separators", () => {
    expect(isRemoteWorkspacePlaceholderPath("/var/lib/zxcz/.zxcz-remote/ws-1")).toBe(true);
    expect(isRemoteWorkspacePlaceholderPath("C:\\zxcz\\.zxcz-remote\\ws-1\\README.md")).toBe(true);
    expect(isRemoteWorkspacePlaceholderPath(".zxcz-remote/repo/src/index.ts")).toBe(true);
  });

  it("ignores local paths and empty values", () => {
    expect(isRemoteWorkspacePlaceholderPath(null)).toBe(false);
    expect(isRemoteWorkspacePlaceholderPath(undefined)).toBe(false);
    expect(isRemoteWorkspacePlaceholderPath("")).toBe(false);
    expect(isRemoteWorkspacePlaceholderPath("/Users/dev/code/zxcz-code")).toBe(false);
    expect(isRemoteWorkspacePlaceholderPath("/Users/dev/code/.zxcz-remote-backup/app")).toBe(false);
  });
});
