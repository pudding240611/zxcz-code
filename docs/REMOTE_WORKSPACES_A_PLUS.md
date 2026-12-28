# A+ remote workspaces

A+ is the approved architecture for development on machines without AI accounts.
The TypeScript zxcz-code server on oracle-phi is the sole workbench for Web and native iOS.
It owns sessions, CPA, model accounts, Codex, Claude, agy and multi-agent orchestration.
Native local projects remain supported. [Peer links](internals/05_remote.md) are optional
for delegation between independent workbenches.

The workbench connects to an independently operated MCP gateway & runner on loopback —
originally upstream `webcodex v0.5.1`, now evolving in the companion standalone repository
[pudding240611/zxcz-runner](https://github.com/pudding240611/zxcz-runner).
Each remote Mac or VPS runs the matching runner in a rootless container or VM with **no AI
CLI or AI account**. Mount only the authorized checkout. Enforce fixed egress and an explicit
`local_forwards` allowlist outside the model's control. The Seattle pilot used a fixed phi warp
exit. Do not expose the control socket, host home, credentials or real host identity to jobs.
The runner must independently enforce project scope and deny access outside its mount.

## Four integration boundaries

1. **Remote Workspace Binding** pins a thread and its descendants to an authorized project
   and runner. The only local working directory is an empty, credential-free read-only
   placeholder. Reject secondary roots, local worktrees and unavailable targets. Never retry
   on the hub. Admit one writer per workspace across clients. Cross-hub `delegatedFrom`
   children remain read-only. Same-project local delegated children default to read-only in
   `read-only`/`plan` modes (allowing concurrent read-only reviews), or may temporarily borrow
   the parent's exclusive write lock via **Write-Lease Handoff** when delegated in
   `full-access` mode (suspending parent writes until the child settles and atomically
   returning the write lock on child exit). An umbrella remote project may optionally list
   explicit standalone target project IDs in `allowedDelegateProjects` (default `[]`,
   fail-closed). Only a live top-level non-peer thread may delegate via `target.projectId`
   into an allowlisted remote target binding on the same `runnerId` and `mcpEndpoint` with
   a distinct `remoteProject`; each child receives only the target project's placeholder,
   remote home, bearer token, and independent writer lock (never Write-Lease Handoff from
   the parent), enabling concurrent writable children across distinct allowlisted projects.
   For blind review provision a separate immutable
   snapshot at a fixed commit and permit only reads.
2. **MCP Policy & Redaction Adapter** exposes the `workspace` remote tools plus an explicit
   project-scoped orchestration allowlist (`orchestrator_capabilities`, `delegate_task`,
   `task_status`, `task_cancel`, `background_wait`, `thread_read`, `thread_send`,
   `thread_wait`, `thread_interrupt`), and sends primary `X-Zxcz-MCP-Surface: zxcz-v1` and
   `X-Zxcz-MCP-Profile: direct` headers alongside transitional `X-WebCodex-MCP-*` compatibility
   headers during handshake (and post-handshake unless the runner declares `mcp_header_protocol:
   "zxcz-only"`). Handshake verifies `capabilities.experimental.zxcz`
   (`surface: "zxcz-v1"` and `current_admission_seq`) and fails closed otherwise. Adapters
   consume and validate `structuredContent` internally, then strip `structuredContent` before
   forwarding redacted `content[0].text` to the model. Host, worktree, browser, preview,
   scheduled-task, cross-project, and linked-environment tools remain fail-closed. Bind every
   remote call server-side. Reject conflicting selectors before forwarding.
   `X-Zxcz-MCP-Project` / `X-WebCodex-MCP-Project` is a preference and grants no authority. Preserve exact
   `read_revision` values and edit text. Restore only placeholders issued for that scope. No
   additional branding or sensitive host information may reach the model. Isolate the provider
   process too, with a restricted home, tools and network. Output filtering is defense in depth.
   Reuse only focused redaction rules and fixtures from `a041539c32`.
3. **Remote Git Adapter** calls `review_changes`, `read_workspace_changes`, `read_git_log`
   (including `parents` / `first_parent`), and `read_git_blob` directly over `zxcz-v1` MCP
   (without `call_runtime_tool` wrapping) for the right-hand Diff panel. Selected-commit diffs
   handle ordinary commits, root commits (against the empty Git tree), and merge commits with
   explicit `parent_policy` (`first_parent` or `exact`, failing closed when missing). Diff file
   expansion uses `read_git_blob` for historical revisions and `read_files` for working-tree
   files. Local checkpoints, rollback, host filesystem/directory access, local Git
   mutations/worktrees, and local host terminals fail closed for remote workspaces.
4. **Remote Job Bridge** connects `thread.stop`, Force Stop, and abandoned-turn recovery to
   direct `stop_job`, `observe_jobs`, `list_jobs(status: "active")`, and
   `fence_execution_requests` (without `call_runtime_tool` wrapping) and confirms terminal
   state before releasing the exclusive writer lock. Each `run_shell`/`run_process` sends a
   hub-minted `client_request_id` and pre-dispatch `sent_after_seq` watermark so interrupted
   executions can be atomically queried and tombstoned via `fence_execution_requests`
   (`admitted_uncertain` and `evicted_unknown` fail closed, and `fenced_not_admitted` prevents
   late in-flight arrivals from executing). Job state uses orthogonal `lifecycle`, `terminal`,
   and `server_recovery_state` (`recovering` fails closed); `list_jobs` returning
   `truncated: true` fails closed. Enforce exclusive writes on the runner even after a
   disconnect or workbench restart. Synchronous file mutations hold writer exclusion until
   settled (or, if transport drops mid-edit, until the tool-timeout grace window elapses and a
   runner control probe succeeds, while definitive pre-execution rejections release immediately).

Keep deployment, runner upgrades and credentials outside the integration. Never restore
the managed Hub, installer or deep integration removed by PR #22. Legacy placeholder
records remain blocked.

## Provisioning the first two modules

Use a dedicated server project ID (register via `POST /api/projects/mutate` with an explicit
`projectId` so it matches the placeholder basename; `zxcz project add` generates a random UUID).
Set its workspace root to an existing, empty physical directory ending in
`/.zxcz-remote/<project-id>`. Mount it read-only and remove all write bits (`chmod 0555`).
Keep the parent under administrator control. Never repurpose a native thread or point the
binding at a checkout. Add an entry to the server's state-directory `remote-workspace.json`,
preserving all retired entries.

```json
{
  "projects": {
    "example-id": {
      "workspaceKind": "remote",
      "backend": "mcp",
      "mcpEndpoint": "http://127.0.0.1:18480/mcp",
      "remoteProject": "agent:seattle:renewal-radar",
      "runnerId": "seattle",
      "access": "read-only",
      "allowedDelegateProjects": ["target-subrepo-id"]
    }
  }
}
```

When configuring `allowedDelegateProjects` on an umbrella workspace, keep the umbrella
thread in planning/coordination (or set the umbrella binding to `access: "read-only"`)
while delegated children hold target sub-repo write locks, and ensure each writable target
project in `allowedDelegateProjects` points to a disjoint checkout root on the runner.

Store a project-scoped bearer token in `workspace-<project-id>.token` in the server's
secrets directory with mode 0600. Keep this file out of the provider sandbox. The endpoint
is pinned to the pilot loopback address. Start a fresh thread with built-in MCP enabled.
Only a top-level full-access thread outside plan mode on a `write` binding—or a single direct
same-project full-access delegated child holding a temporary Write-Lease Handoff from that
parent—may edit or execute commands. Cross-hub `delegatedFrom` children and `read-only`/`plan`
children receive read-only access, and local checkpoints/rollback are disabled for remote
projects. Provision an immutable runner checkout before starting a blind review. In this phase
the workbench writer lock covers one server process across active turns and any pending or
unconfirmed background job stop. Keep other writers out at the execution layer.
Re-read source in a new turn before editing masked content.

### Application vs. OS deployment isolation

- **Enforced by the server adapters:** strict `workspace`-only MCP routing (fail-closed across
  startup, resume, rollback, session open, and `/mcp`), disabling built-in shell/edit/external-MCP
  tooling on Codex and Claude, isolated per-project remote homes for Codex and Claude (excluding
  host skills, memories, plugins, and other projects' history) and per-run `GEMINI_HOME` with empty
  `mcp_config.json` and disabled client file reads on Antigravity, dedicated non-shared Codex
  app-server sessions for remote threads, stripped hub prompt/branding/resource-budget injection,
  and sanitized provider environment variables.
- **OS process sandbox on Linux (`bubblewrap`):** on Linux hosts with unprivileged `bwrap`
  available, remote workspace provider processes (`agy`, `codex`, `claude`) are launched inside a
  `bwrap` namespace (`--unshare-uts --unshare-pid --unshare-ipc --hostname devbox --tmpfs /`) with
  synthetic `/etc/{hostname,hosts,passwd,group,timezone,localtime}`, an empty writable `/home/agent`,
  narrow read-only binary/runtime mounts, the empty read-only placeholder `cwd`, and only that
  provider's isolated remote home mounted writable (keeping host network namespace for loopback MCP
  and egress proxy routing). Set `ZXCZ_REMOTE_SANDBOX=required` to fail closed if `bwrap` is
  unavailable, or `ZXCZ_REMOTE_SANDBOX=off` to bypass it. On non-Linux hosts or Linux hosts without
  `bwrap`, deploy the workbench inside an isolated OS account, container, or VM whenever host files
  must remain unreadable to provider processes.
