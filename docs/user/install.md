# Install zxcz Code

zxcz Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install zxcz Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch zxcz Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Start from the [source checkout](../../README.md) to run the fork on a computer or VPS. For a packaged installation, choose a zxcz Code [release](https://github.com/pudding240611/zxcz-code/releases) that contains a native archive for your platform and `SHA256SUMS`, then run `sh scripts/install.sh` or `./scripts/install.ps1` from this repository. Use `ZXCZ_VERSION` (legacy `T3CODE_VERSION` still works as a fallback) to pin that release. The native CLI command is `zxcz`.

| Task                          | Command                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| Start server and open web app | `zxcz` (or `zxcz ./my-project`)                                           |
| Start server without browser  | `zxcz serve`                                                              |
| Set up remote access          | `zxcz up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `zxcz service install` ([Background service](./background-service.md))    |
| Update                        | `zxcz update`                                                             |
| Reclaim database space        | `zxcz doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `zxcz uninstall`                                                          |

If `zxcz` reports a server is already running, connect with `zxcz pair` or pass a separate `--base-dir`. New installs store data in `~/.zxcz` by default; existing `~/.t3` installs stay in place unless overridden with `ZXCZ_HOME` / `T3CODE_HOME` or `--base-dir`. Run `zxcz --help` for all commands.

### Intel Macs

There is no standalone `zxcz` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/pudding240611/zxcz-code
cd zxcz-code && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Use `vp run dev:desktop` from a [source checkout](../operations/00_development.md#first-checkout), or choose a desktop artifact when offered by [zxcz Code releases](https://github.com/pudding240611/zxcz-code/releases).

### The `t3` command

The desktop app bundles `t3` and sets it up on first launch (manage anytime under **Settings → About → t3 command**). Use **Add to PATH** if needed, then open a new terminal. The bundled launcher is separate from the standalone `zxcz` command.

- **Open a folder in the running desktop app**: With the standalone CLI installed, run `zxcz app` (or `zxcz app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar. If the desktop app uses a custom data directory, pass the same `--base-dir`.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). zxcz Code manages its own server runtime inside WSL automatically.

## Mobile app

Open the pairing URL from your server in the phone's browser. For a native client, build the fork from the [mobile source](../../apps/mobile/README.md). See [remote access](./remote-access.md) to connect the phone and server.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                 | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Codex**        | Connect with ChatGPT in Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. | [Codex](./providers-codex.md)             |
| **Claude**       | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                               | [Claude](./providers-claude.md)           |
| **Cursor**       | Sign in in Settings or install [Cursor CLI](https://cursor.com/cli) and run `agent login`.                               | [Cursor](./cursor.md)                     |
| **Grok Build**   | Install [Grok Build CLI](https://x.ai/cli) and run `grok login`.                                                         | [Grok](./providers-grok.md)               |
| **Antigravity**  | Install managed runtime and sign in with Google in Settings.                                                             | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                   | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                 | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                            | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                          | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                              | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during zxcz Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
ZXCZ_CODEX_PROBE_TIMEOUT_MS=60000 ZXCZ_CLAUDE_PROBE_TIMEOUT_MS=60000 zxcz serve
```

| Provider     | Environment variable                 |
| ------------ | ------------------------------------ |
| Codex        | `ZXCZ_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `ZXCZ_CLAUDE_PROBE_TIMEOUT_MS`       |
| Cursor       | `ZXCZ_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `ZXCZ_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Grok         | `ZXCZ_GROK_PROBE_TIMEOUT_MS`         |
| Kiro         | `ZXCZ_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `ZXCZ_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `ZXCZ_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `ZXCZ_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `ZXCZ_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `ZXCZ_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

Legacy `T3CODE_*_PROBE_TIMEOUT_MS` names continue to work as fallbacks when the corresponding `ZXCZ_*` variable is unset or blank.

## Next steps

- [User guide index](./README.md): overview of how zxcz Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating zxcz Code](./updating.md): keep apps, servers, and providers up to date.
