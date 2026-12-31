# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC. Foreground CLI processes do not self-update.

Install a capable launcher locally before using probation. Remote updates replace the server child
while the updater's launcher stays on disk and remains the service manager's entry point, including
after rollback. Protocol 3 and 4 launchers still support manual updates with the original commit
handshake. Both launcher and staged runtime must advertise `probation-v1` to use the soak.
Installations preflight exact versions before publishing immutable runtimes.

## Probation and database recovery

The launcher records a pending update, checks backup space, and joins the old child before taking
the probation snapshot. It records SQLite's resolved path and original file presence and fingerprints
the main file and its WAL and SHM sidecars. The snapshot is retained across launcher and child
restarts. Files outside SQLite are outside the rollback boundary.

The new runtime finishes its migrations, binds HTTP, and checks SQLite writes and reads, the
orchestration and workflow stores, and static app delivery where configured. With workflows enabled,
it also opens the engine's durable storage while leaving definition loading, execution, and
scheduling parked. It exercises a loopback WebSocket upgrade through normal authentication and
calls `server.probe` with a short-lived credential scoped to that method. The result must identify
the expected environment and runtime. Provider and relay availability are outside the local health probe.

After `prepared`, the launcher durably selects the candidate and stabilizes immediately once probes stay continuously healthy across the brief soak (`continuousHealthyMs`, 10 seconds), bounded by a 3-minute retry deadline (`windowMs`) across candidate restarts. Health results belong to a single child generation. Two consecutive failed probes retire that child. Three failed generations, a hard readiness failure, or failing to reach continuous health before the deadline trigger rollback. During the brief probation window, external HTTP reads, auth session endpoints, and `/ws` clients connect and read state without a 503 blackout, while state-changing commands and external-effect workers stay parked behind `awaitCommandReady` until stabilization. `GET /api/server/update-status` reports the pending update ID and, after selection, its deadline. Normal readiness and launcher shims move only after the launcher durably acknowledges stabilization.

Rollback records its intent and quarantines the exact candidate version before restoring SQLite.
The launcher joins the candidate and verifies the snapshot under the ownership lock before
restoring. Another process (a CLI command, a duplicate server, a `sqlite3` session) can have the
database open, and copying over files it holds corrupts the restore. Under SQLite's exclusive lock
no other connection holds state for the database, and a connection that opens or first reads later
waits; if a process keeps the database open, rollback restores into a staged file (folding any WAL
into it) and renames it into place so that process keeps the old inodes. On macOS, `cp -c` replaces
the file rather than copying in place, so an idle connection opened earlier keeps the old inode.
It keeps the intent and backup until the restored database and previous selection are
durable. A missing or corrupt backup, insufficient disk space, or conflicting database ownership
puts recovery on hold. In particular, the previous runtime must never open the candidate's database.

The quarantine ledger survives subsequent selections and pruning. The launcher publishes the recovery
copy first and uses the latest valid revision to repair a lagging copy before starting a runtime.
Use `zxcz update quarantine` to inspect it and `zxcz update --clear-quarantine <version>` to allow a
specific version to be tried again under managed update policy. A failed retry can quarantine that
version again.

## Automatic updates and reconnect

`autoUpdateServer` defaults to false in server settings and can be locked by managed settings.
When enabled, a capable boot-service launcher stages a newer release on the current track, using the
managed mirror when configured. At handoff the server fences admission, checks for active work, and
rechecks effective policy and settings. A busy server defers the handoff.

An accepted update RPC is pending. Clients correlate the launcher's update ID with the reconnected
ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff because
installing stops the bundled backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
