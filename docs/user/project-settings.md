# Settings and project overrides

zxcz Code separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

- **All environments**: Bulk-edits every currently connected environment (offline environments keep their values). Controls show **Mixed** where environments disagree.
- **Project scope**: Creates a project override for that setting without changing environment defaults. Settings that cannot be overridden appear read-only.
- **Inheritance order**: `Project override` → `Environment setting` → `t3.json` in the repo → `Built-in default`. Leave a setting on **Inherit** to defer to the next tier.
- Click the **layers icon** beside a server setting to inspect its inheritance chain, jump to overriding projects, or **Reset all** back to the environment default.
- **Per-project providers**: With a project selected in **Settings → Providers**, toggling a provider enables or disables it for that project only (in either direction). Running turns finish; no new turns start on a disabled provider.

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**).
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, zxcz Code generates a two-character monogram (or single CJK character) from the project name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).

## Worktree settings

Configure worktrees in **Settings → Worktrees** (environment default or project override):

- **Projects inside another repository** need to be committed to that repository to start a worktree. zxcz Code reports the parent repository's root when the folder is untracked. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Branch naming**: Choose a static prefix (default `t3/`), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. Falls back to the temporary branch name if generation fails or collides.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (macOS beta)**: Enable **Settings → Labs → Fast worktree checkout** (Git 2.42+) to clone new worktrees via APFS copy-on-write from a local cache. Falls back to normal checkout for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- **Triggers**: Inactive days, days after settlement (`0` = next cleanup), merged PRs (including GitHub squash/rebase merges into the default branch), or settled/archived threads with no commits beyond the default branch.
- **Safety**: Active sessions and shared worktrees are never removed. **Keep worktrees with local changes** defaults to **Uncommitted changes** (protects tracked edits and untracked files; removes ignored files like `.env`/build output). Choose **Any local files** (also protects ignored files except `node_modules`) or **Edited tracked files** (protects tracked edits only).
- **Delete with deleted threads**: Enable **Delete worktrees with deleted threads** to automatically clean up safe worktrees once their last thread is deleted.
- **Scratch folders**: Inactive and settled rules also apply to [no-project scratch folders](./thread-sidebar.md#start-without-a-project) (skipped if they contain a Git repo or enabled scheduled task). Because scratch files aren't in Git, deleted files cannot be recovered.
- **Manual run**: Click **Delete now** to run rules immediately and inspect what was removed, kept, or orphaned (untracked folders are listed but never auto-deleted).
- **Captures and logs**: Browser captures and rotated logs have separate machine-wide retention periods.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## Scheduled tasks and webhooks

Create and manage scheduled tasks in **Settings → Scheduled tasks** (web, desktop, and mobile).

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (settle it instead).
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [T3 Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.

## WebCodex workspaces

Add a zxcz Code project with a local folder. In Web or Desktop, open **Settings → Projects → WebCodex remote workspace** or choose **WebCodex remote workspace** in the command palette for the current project. In the native mobile app, open **Settings → WebCodex remote workspaces** and select the project in the filter. Each remote workspace needs its own zxcz Code project, and the WebCodex badge in chat opens the settings for that checkout.

### Connecting a WebCodex server

You can run WebCodex inside zxcz Code or connect to an external server:

- **Built-in Hub**: Turn on **Use built-in Hub** to install, start, and manage `webcodex-server` directly from zxcz Code with automatic internal authentication. Generate short-lived pairing codes to enroll macOS or Linux runners, view connected runners, and revoke runner access from Settings.
- **External server**: Switch off **Use built-in Hub**, then save your WebCodex server origin and a personal access token. Clearing the token pauses remote access while retaining project bindings. Changing the endpoint clears the saved token unless you supply a replacement. Revoking the configuration removes the origin, token, and all bindings on that zxcz Code server.

Settings binds the saved token to the WebCodex server origin. If you edit the origin in the binding file directly, zxcz Code disables that credential until the origins match again or you save a replacement token.

### Binding a project, access mode, and capabilities

Pick a registered project from the runner list or enter its `agent:<runner ID>:<WebCodex project ID>` target, then choose how agents access it:

- **Full: Transparent Redacting Proxy (Recommended)** (default for new bindings): Exposes native WebCodex tools—files, edits/patches, Git status and diffs, shell and persistent shell, and jobs—pinned to the bound project.
- **Restricted: Legacy 8 `remote_*` tools**: Limits the agent to curated file, search, edit, diff, and validation-job tools without arbitrary shell access.
- **Trusted subdirectories (optional)**: Restrict remote reads, searches, edits, diffs, shell commands, and checks to specific relative directories inside the bound project instead of the entire project root.
- **Extended remote runner capabilities** (**Full** mode only, all **off by default**): Enable per project when you want an agent to operate beyond the project directory on the bound runner:
  - **Computer Use** — remote desktop observation, screenshots, clipboard, and input control.
  - **Browser automation** — observing and controlling browser tabs on the runner.
  - **Plugins** — invoking native WebCodex plugins installed on the runner.
  - **Local MCP** — calling runner-local MCP servers through the WebCodex gateway.
- **Private terms** (Web and Desktop, **Full** mode only). Enter one term per line to redact it from WebCodex tool results for this project. Save an empty list to remove the extra terms.

Settings also shows the active target and a read-only list of remote validation jobs formatted in the zxcz Code server's time zone. Unbind the target to return a single checkout to its local folder.

### Manual server setup

For manual configuration against an external WebCodex server, find the zxcz Code project ID in the result of `t3 project add`. In the zxcz Code server's `userdata` directory, create `remote-workspace.json`. Set `url` to an HTTPS origin or a loopback HTTP origin, with no path, query, or fragment. In `projects`, map each zxcz Code project ID to its `agent:<runner ID>:<WebCodex project ID>` target. Optionally add `modes` (`"full"` or `"restricted"`), `capabilities` (`computerUse`, `browser`, `plugins`, `localMcp`), and `trustedSubpaths` (arrays of relative directories without leading slashes or `..`). Write the personal access token as one line of at least eight printable ASCII characters with no spaces in `userdata/secrets/remote-workspace-pat.bin`. For a manual origin change, remove the old token before editing the binding file, then save the replacement token. Use regular files for both, with permissions set to `0600` on Unix or restricted to the server account on Windows. If you are updating an older binding, move the token to the secrets file and remove the `token` field from the JSON.

```json
{
  "url": "<WebCodex server origin>",
  "projects": {
    "<zxcz Code project ID>": "agent:<runner ID>:<WebCodex project ID>"
  },
  "modes": {
    "<zxcz Code project ID>": "full"
  },
  "capabilities": {
    "<zxcz Code project ID>": {
      "computerUse": false,
      "browser": false,
      "plugins": false,
      "localMcp": false
    }
  },
  "trustedSubpaths": {
    "<zxcz Code project ID>": ["packages/app"]
  }
}
```

### Turns, permissions, and privacy

Binding changes take effect while the server is running. If a project's binding, mode, or trusted subdirectories change during a turn, send a new message in the project before making edits or running remote actions. The next turn also gives the agent the updated workspace instructions. Native commands such as `/compact` may defer a binding notice until the next conversational turn.

The provider needs access to zxcz Code's built-in MCP server to discover and use remote workspace tools.

| Provider                                          | Workspace instructions | WebCodex tool discovery                                                         |
| ------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------- |
| Codex, Claude Code, Cursor, Antigravity, Pi       | Supported              | Through zxcz Code's built-in MCP connection                                     |
| OpenCode 1.x and 2.x                              | Supported              | Available with an OpenCode server started by zxcz Code                          |
| Muse Code                                         | Supported              | Requires a Muse version that supports session MCP servers                       |
| ACP agents, including Registry and local commands | Supported              | Requires an agent that accepts and exposes the MCP server supplied by zxcz Code |

Remote edits require an active turn with **Auto-accept edits**, **Auto**, or **Full access**. Starting or stopping checks, running remote shell commands, and invoking mutating extended capabilities require **Full access**. zxcz Code enforces the mode the provider actually started in, the current thread mode, and any administrator limit. **Plan** mode allows inspection.

Threads bound to the same remote project share its checkout. Review remote changes in the agent's tool output. zxcz Code's built-in Git, terminal, worktree, and checkpoint features use the local folder. While bound, zxcz Code omits local workspace directory grants from the turn, confines project tools to the bound project root (or configured trusted subdirectories), blocks writes inside `.git`, maps the project root to `/workspace`, and strips or redacts sensitive remote host information—including IP and MAC addresses, private hostnames, runner identifiers, personal usernames, time zones and UTC offsets, locales, kernel fingerprints, access tokens, and host file paths outside the project—from tool responses, errors, and job logs.

Remote checks and shell commands run with the WebCodex Runner account's permissions. Projects that share one Runner account can access each other's files and are not isolated on the Runner itself. Use one Runner account per project for Runner-side isolation.
