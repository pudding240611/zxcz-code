# Running zxcz Code in the background

Run zxcz Code as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install the `zxcz` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| Set up access from other devices        | `zxcz up`                                                                     |
| Check how other devices reach it        | `zxcz status`                                                                 |
| Install and start (or repair)           | `zxcz service install`                                                        |
| Check status and log path               | `zxcz service status`                                                         |
| Update to a newer release               | `zxcz update`                                                                 |
| Restart                                 | `zxcz service restart`                                                        |
| Stop and remove from startup            | `zxcz service uninstall`                                                      |
| Remove service, launcher, and downloads | `zxcz uninstall` (keeps `userdata` and `service.env` in `~/.zxcz` or `~/.t3`) |

- Pairing codes are never written to logs; run `zxcz pair` or `zxcz up` on the host to connect a device.
- `zxcz update` asks before restarting (pass `--yes` in scripts). Pin a version with `zxcz update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

Guarded updates keep the existing launcher so it can manage probation and rollback. If `zxcz service status` shows an older launcher and you want the launcher fixes from your active release, wait for the update to finish. On the service host, check that `zxcz --version` matches the active version, then run `zxcz service install --replace-launcher` from a host terminal. The command requires an installed release with probation support and restarts the service, interrupting active work. Run `zxcz service status` again to verify both versions match.

## Local network access

New services bind to localhost only. Run `zxcz up --lan` (sets `ZXCZ_LAN=true` in `service.env` and clears any legacy `T3CODE_LAN`) to listen on LAN and Tailscale addresses for direct desktop/mobile connections, or `zxcz up --no-lan` to disable it. Anyone on that network can reach the port (gated by pairing). `ZXCZ_HOST` overrides `ZXCZ_LAN` (legacy `T3CODE_*` equivalents remain supported as fallbacks when `ZXCZ_*` is unset or blank). Hosted `app.t3.codes` always uses T3 Connect.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your zxcz Code home directory (`~/.zxcz/service.env` for new installs; existing `~/.t3` installs stay in place at `~/.t3/service.env`). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
ZXCZ_PORT=3773
ZXCZ_HOST=127.0.0.1
```

- `ZXCZ_*` variables take precedence over legacy `T3CODE_*` names (which are still read as fallbacks when the `ZXCZ_*` value is unset or blank).
- `PATH`, `ZXCZ_HOME` / `T3CODE_HOME`, `ZXCZ_INSTALL_BIN_DIR` / `T3CODE_INSTALL_BIN_DIR`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `zxcz service restart` after editing (and `chmod 600 ~/.zxcz/service.env` — or `~/.t3/service.env` on existing installs — if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so zxcz Code starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the executable listed in `~/Library/LaunchAgents/de.zxcz.code.service.plist`.
- **Windows**: Runs windowless via Task Scheduler (`t3code-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

> Note: Signing out of T3 Connect does not stop or uninstall the background service.

## Keep the server responsive under load (Linux)

With systemd, zxcz Code limits the memory, swap, and CPU that agents share, taking the host's cgroup limits into account. If an agent hits the memory limit, run heavy checks one at a time and reduce the number of workers.

To set your own limits, add `ZXCZ_AGENT_MEMORY_MAX`, `ZXCZ_AGENT_MEMORY_HIGH`, `ZXCZ_AGENT_SWAP_MAX`, or `ZXCZ_AGENT_CPU_QUOTA` (formerly `T3CODE_AGENT_*`) to [the service environment](#configure-the-service-environment). Memory and swap accept byte sizes like `8G` and `512M`. CPU accepts percentages like `250%` (2.5 cores). Use `infinity` to remove a limit zxcz Code sets.

For additional OOM protection for the server and remote access services, run as your normal user.

```sh
zxcz service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `zxcz service restart` for OOM-killer protection to take effect, or `zxcz service protect --undo` to remove it.

## Troubleshooting

Run `zxcz service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run zxcz Code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                             |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                  |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status zxcz.service`, then run `zxcz service install`.                                                        |
| `restart-pending`                      | Run `zxcz service restart` to switch to the newly installed version.                                                                              |

For T3 Connect issues, see [T3 Connect troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

zxcz Code automatically prunes old internal history while keeping conversations. Older databases that still hold freed space show a **Reclaim** button in **Settings → Maintenance** when at least 1 GiB is reclaimable (pauses the server/agents during repair).

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
zxcz doctor          # Interactive repair (auto-stops/restarts a background service)
zxcz doctor --dry-run
zxcz doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `zxcz doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
