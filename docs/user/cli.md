<a name="cli-reference-t3"></a>

# CLI reference (`zxcz`)

The `zxcz` command runs and manages zxcz Code servers, background services, remote access, threads, workflows, and diagnostics. Run `zxcz --help` or `zxcz <command> --help` for full flags.

See [Install zxcz Code](./install.md#command-line) for source and native CLI setup.

## Running and connecting

| Command                      | Description                                                                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `zxcz [path]` / `zxcz start` | Start a foreground server and open the web app (optionally in a project directory).                                              |
| `zxcz serve`                 | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                     |
| `zxcz app [path]`            | Open a directory as a project/thread in the running desktop app.                                                                 |
| `zxcz up`                    | Interactive setup for remote access (T3 Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `zxcz connect`               | Manage T3 Connect (`zxcz connect`, `status`, `login`, `logout`, `link`, `unlink`).                                               |
| `zxcz status`                | Show how other devices can reach this host (`--json`).                                                                           |
| `zxcz pair`                  | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                    |

## Background service and updates

| Command                           | Description                                                                                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zxcz service`                    | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `zxcz update [version]`           | Update `zxcz` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                  |
| `zxcz install` / `zxcz uninstall` | Install or remove the `zxcz` launcher and background service (keeps `~/.t3/userdata`).                                                              |

## Threads, projects, and workflows

| Command         | Description                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zxcz thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `zxcz project`  | Manage projects on the host (e.g. `zxcz project add <path> --track <folder>`).                                                                                                                                |
| `zxcz workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                        |

## Environments, auth, themes, and policy

| Command            | Description                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `zxcz environment` | Link or manage peer environments (`zxcz environment link <addr> --pairing-code <code> --access <mode>`, `--from <file>`).                              |
| `zxcz auth`        | Manage pairing codes, sessions, and T3 Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`). |
| `zxcz theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                    |
| `zxcz policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).              |

## Diagnostics and maintenance

| Command              | Description                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| `zxcz doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`).                                       |
| `zxcz browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `zxcz trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `zxcz triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                    |
| `zxcz feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
