# Borrowing from upstream T3 Code

This fork is a personal adaptation of [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code). It does **not** aim to track upstream or merge it wholesale; the two have diverged by thousands of commits and a full merge conflicts in hundreds of files. Instead, pull in individual upstream bug fixes, performance work, security fixes, and ideas worth adopting.

## Find candidates

Upstream radar reads new `upstream/main` commits since the last scan, scores them as bugfix / perf / security / feature, and files deduplicated optimization proposals:

```sh
zxcz radar sources --project <project-id>
zxcz radar scan --project <project-id> --fetch --dry-run
zxcz radar scan --project <project-id> --fetch
```

Review the proposals in the **Dispatch console** and accept or dismiss each one. Ensure the `upstream` remote points at `https://github.com/pingdotgg/t3code.git` and fetch it with `git fetch --no-tags upstream main` before inspecting or picking commits. Because `zxcz-code` starts from a standalone orphan commit without shared git ancestry with `pingdotgg/t3code`, sync changes by `cherry-pick` or manual port rather than `git merge` or `git merge-base`.

## Adopt a change

- **Small, self-contained fix**: `git cherry-pick -x <sha>` onto a branch from `main`. `-x` records the upstream SHA so radar and future readers can see where it came from.
- **Fix touching code the fork has rewritten**: reimplement it by hand against the fork's version and cite the upstream SHA in the commit body. Don't force a cherry-pick through large conflicts.
- **Upstream feature or refactor**: treat it as a reference design, not a patch. Adopt it only when it solves a problem you have.

Run `vp run check:changed` before merging back into `main`.

## Keeping borrowing cheap

- Put fork features in their own modules (for example `apps/server/src/workspace/`, `packages/client-runtime/src/connection/cloudflareAccess.ts`) and keep the hooks into upstream-owned files (`ws.ts`, `orchestration-v2/Orchestrator.ts`, `serviceLauncher.ts`, `mcp/OrchestratorMcpService.ts`) thin. The less a file diverges, the more upstream fixes to it still cherry-pick cleanly.
- Avoid formatting or rename churn in upstream-owned files.
