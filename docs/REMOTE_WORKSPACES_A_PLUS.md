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
records remain blocked. Three-provider acceptance against `agent:seattle:renewal-radar`
follows the Git and job work.

## Provisioning the first two modules

Use a dedicated server project ID. Set its workspace root to an existing, empty physical
directory ending in `/.zxcz-remote/<project-id>`. Mount it read-only and remove all write
bits. Keep the parent under administrator control. Never repurpose a native thread or
point the binding at a checkout. Add an entry to the server's state-directory
`remote-workspace.json`, preserving all retired entries.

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
execute commands. Children must use the same project and receive read-only access.
Provision an immutable runner checkout before starting a blind review. In this phase the
workbench writer lock covers one server process and one turn. Keep other writers out
at the execution layer. Re-read source in a new turn before editing masked content.
