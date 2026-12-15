# A+ remote workspaces

A+ is the approved architecture for development on machines without AI accounts.
The TypeScript zxcz-code server on oracle-phi is the sole workbench for Web and native iOS.
It owns sessions, CPA, model accounts, Codex, Claude, agy and multi-agent orchestration.
Native local projects remain supported. [Peer links](internals/05_remote.md) are optional
for delegation between independent workbenches.

The workbench connects to an independently operated webcodex v0.5.1 server on loopback.
Each remote Mac or VPS runs the matching runner in a rootless container or VM with **no AI
CLI or AI account**. Mount only the authorized checkout. Enforce fixed egress and an explicit
`local_forwards` allowlist outside the model's control. The Seattle pilot used a fixed phi warp
exit. Do not expose the control socket, host home, credentials or real host identity to jobs.
The runner must independently enforce project scope and deny access outside its mount.

## Four integration boundaries

1. **Remote Workspace Binding** pins a thread and its descendants to an authorized project
   and runner. The only local working directory is an empty, credential-free read-only
   placeholder. Reject secondary roots, local worktrees and unavailable targets. Never retry
   on the hub. Children can only lose privileges. Admit one writer per workspace across
   clients. For blind review provision a separate immutable snapshot at a fixed commit and
   permit only reads. Reading a changing working tree cannot establish a blind review.
2. **MCP Policy & Redaction Adapter** exposes only `workspace` and sends
   `X-WebCodex-MCP-Surface: cli` and `X-WebCodex-MCP-Profile: direct`.
   Bind every call server-side. Reject conflicting selectors before forwarding.
   `X-WebCodex-MCP-Project` is a preference and grants no authority. Preserve exact
   `read_revision` values and edit text. Restore only placeholders issued for that scope.
   No additional branding or sensitive host information may reach the model. Isolate the
   provider process too, with a restricted home, tools and network. Output filtering is
   defense in depth. Reuse only focused redaction rules and fixtures from `a041539c32`.
3. **Remote Git Adapter** (next phase) reads status, diffs and previews directly over MCP
   for the right-hand Diff panel. Disable local checkpoints and rollback for remote projects.
4. **Remote Job Bridge** (next phase) connects `thread.stop` to `stop_job` and confirms
   terminal state. Until then, a stopped thread gives no assurance a remote job stopped.
   Enforce exclusive writes on the runner even after a disconnect or workbench restart.

Keep deployment, runner upgrades and credentials outside the integration. Never restore
the managed Hub, installer or deep integration removed by PR #22. Legacy placeholder
records remain blocked.

Modules 1 and 2 have passed live three-provider acceptance (Codex, Claude, and Antigravity)
against `agent:seattle:renewal-radar` on `v0.1.14-fork.39` (PR #47-#50), including:

- `webcodex v0.5.1` CLI surface tool allowlisting (`search_project_texts`) and startup probing (PR #48);
- `default_tools_approval_mode: "approve"` scoped exclusively to remote `mcp_servers.workspace` under Codex `approvalPolicy: "never"` (PR #49);
- copying `antigravity-oauth-token` and `installation_id` into isolated per-run `remote-gemini-home` profiles (PR #50).

Remote Git Adapter (Module 3) and Remote Job Bridge (Module 4) remain the next phase.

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
      "access": "read-only"
    }
  }
}
```

Store a project-scoped bearer token in `workspace-<project-id>.token` in the server's
secrets directory with mode 0600. Keep this file out of the provider sandbox. The endpoint
is pinned to the pilot loopback address. Start a fresh thread with built-in MCP enabled.
Only a top-level full-access thread outside plan mode on a `write` binding may edit or
execute commands. Children—including cross-hub `delegatedFrom` children—receive read-only
access, and local checkpoints/rollback are disabled for remote projects. Provision an
immutable runner checkout before starting a blind review. In this phase the workbench writer
lock covers one server process and one turn. Keep other writers out at the execution layer.
Re-read source in a new turn before editing masked content.

### Application vs. OS deployment isolation

- **Enforced by the server adapters:** strict `workspace`-only MCP routing (fail-closed across
  startup, resume, rollback, session open, and `/mcp`), disabling built-in shell/edit/external-MCP
  tooling on Codex and Claude, isolated per-run `GEMINI_HOME` with empty `mcp_config.json` and
  disabled client file reads on Antigravity, stripped hub prompt/branding/resource-budget injection,
  and sanitized provider environment variables.
- **Requires OS/container deployment isolation on the hub:** provider CLIs run as the workbench OS
  user unless placed in a dedicated OS account, container, or VM with restricted filesystem mounts,
  a restricted provider home, and egress filtering. In particular, ACP has no protocol flag to strip
  Antigravity's built-in read tools, and Codex shares an app-server process across threads on one
  provider instance; deploy the workbench inside an isolated OS boundary whenever host files must
  remain unreadable to provider processes.
