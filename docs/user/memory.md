# Global profile config and cross-project memory

## Personal AGENTS.md, global skills, and MCP templates

For lightweight personal preferences that you want every local session to follow (such as response language, review habits, or temporary workflow rules), configure them once under **Settings → Memory → Environment profile**:

- **Personal `AGENTS.md`**: Always applied to local Codex, Claude, and Antigravity sessions on the active profile without requiring per-thread opt-in or keyword matching. Never place credentials or tokens here. Prefix temporary lines with `[until:YYYY-MM-DD]` to stop applying them automatically after that UTC date.
- **Approved skills**: Staged per profile and exposed to local Codex, Claude, and Antigravity sessions.
- **Non-secret MCP templates**: HTTP/loopback MCP endpoints whose required host environment variables are present are attached automatically to local Codex, Claude, and Antigravity sessions.

A+ remote workspaces stay isolated and never receive local personal instructions, global skills, or external MCP templates.

## Cross-project memory

Save private project preferences, lessons, decisions, conventions, and patterns in **Settings → Memory**. Each environment keeps its own bank. Choose **Project** to keep a note with one registered project, including its worktrees. Choose **Global** for a note you want opted-in projects on that environment to reuse. To generalize a project note, write a separate global note that is safe to use across projects.

Use the search, kind, and topic filters to find a note. Open it to edit its text, pin it, or change its confidence. Archiving takes it out of recall and keeps it under **Archived**, where you can restore it. Environment database backups include saved and archived notes. If a save detects a credential, remove the value before retrying.

To reduce overlapping notes within the same scope and kind without touching pinned or manually edited memories, preview and apply consolidation from **Settings → Memory**, the **Dispatch console**, or `zxcz memory consolidate --dry-run`. Merged notes record provenance links back to their archived source IDs so you can inspect or reverse a merge later.

## Let an agent recall memory

1. In the environment's **Memory** settings, turn on **Allow agent recall**.
2. In the project's **Project memory** settings, choose **Project only** or **Project and global**. When the environment keeps recall within each project, the effective mode stays **Project only**. You can separately let eligible agents save project memories.
3. Start a new thread and turn on **Use private memory** before sending your first message. The composer shows which scopes can be recalled.

Private memory threads are visible to first-party clients with the necessary environment permissions, including **Read environment-wide memory**. Guest links, linked environments, and outside agent clients cannot access them. Pair devices with the memory permissions you intend to grant in **Sharing & access**. If your existing devices lack memory permissions, create a new credential on the host with the [scopes you need](./remote-access.md).

Your selected provider may retain recalled text as part of its prompts and responses. Archiving notes, disabling recall, or revoking a connection affects future access through zxcz Code. If you tighten recall from combined to project-only, start a new private thread to continue with the narrower scope.
