# Updating zxcz Code

zxcz Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline or manual-only) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `zxcz update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once zxcz Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older zxcz Code versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).            |
| Installed `zxcz` CLI                | Run `zxcz update <version>` on the host (then `zxcz service restart` if you declined the restart prompt). |
| `npx` server                        | Use the new version of your original launcher and registry, with the same flags and data directory.       |
| Package manager (Nix, AUR)          | Update via your package manager.                                                                          |

When an update reinstalls and restarts the background service, it automatically migrates an old Linux `t3code.service` unit to `zxcz.service` or an old macOS `com.t3tools.t3code.service` launch agent to `de.zxcz.code.service` for the same zxcz Code home. If you still have the old unit, run `zxcz service install` to migrate it.

By default, the server looks up zxcz Code versions in [this fork’s GitHub Releases](https://github.com/pudding240611/zxcz-code/releases). If you publish your own npm launcher and want the server to look up its versions there, set `ZXCZ_CODE_NPM_RELEASES=1` in the server environment. Provider updates use each server’s local registry and proxy settings.

## Automatic background service updates

Automatic updates are off by default. To opt in, set `"autoUpdateServer": true` in the server's
`userdata/settings.json` inside its zxcz Code home. This requires an up-to-date background service
installed on the host. Your organization may manage the setting.

The service waits for active work to finish before it restarts for an update. The new server checks
its health for ten minutes before it accepts work again. If the update repeatedly fails, the service
can return to the prior version. On the host, run `zxcz update quarantine` to see blocked versions.
To allow a version to be tried again, run `zxcz update --clear-quarantine <version>`.

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.
- Update the mobile app via the App Store or Google Play (background over-the-air updates apply on next app switch and preserve drafts/queued messages).

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the zxcz Code home directory.
- **macOS Alpha → Beta**: Open `/Applications/zxcz Code (Beta).app` manually and re-pin it to the Dock.
- **Desktop won't start**: Use the recovery window's **Update** button, install the linked last-working version, or **Copy details** for a bug report.
