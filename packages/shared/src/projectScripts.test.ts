import { describe, expect, it } from "vite-plus/test";

import { projectScriptRuntimeEnv } from "./projectScripts.ts";

describe("projectScriptRuntimeEnv", () => {
  it("emits ZXCZ_* project root and worktree variables", () => {
    expect(
      projectScriptRuntimeEnv({
        project: { cwd: "/repo" },
        worktreePath: "/repo/.wt/feature",
        extraEnv: { EXTRA: "1" },
      }),
    ).toEqual({
      ZXCZ_PROJECT_ROOT: "/repo",
      ZXCZ_WORKTREE_PATH: "/repo/.wt/feature",
      EXTRA: "1",
    });

    expect(projectScriptRuntimeEnv({ project: { cwd: "/repo" } })).toEqual({
      ZXCZ_PROJECT_ROOT: "/repo",
    });
  });
});
