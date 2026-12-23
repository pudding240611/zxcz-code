// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// The launcher must survive unloadable server versions; use Node built-ins without Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { acquireServiceSelectionLock } from "./cloud/serviceSelectionLock.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./cloud/userManagerOom.ts";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { readZxczEnv } from "@t3tools/shared/zxczEnv";
import { isNoCopyOnWrite, markNoCopyOnWrite, setNoCopyOnWrite } from "./noCopyOnWrite.ts";

import type {
  PendingServiceUpdate,
  ProbationFailureReason,
  ServiceProbation,
  ServiceLauncherChildMessage,
  ServiceLauncherContext,
  ServiceLauncherParentMessage,
  ServiceState,
  ServiceUpdateRecord,
} from "./cloud/serviceProtocol.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherChildMessage,
  isExactServiceVersion,
  parseLegacyServiceState,
  decodeServiceUnit,
  disabledServiceTask,
  encodeServiceTask,
  parseServiceState,
  serializeServiceState,
  PROBATION_CAPABILITY,
  SERVICE_LEDGER_MARKER,
  serviceStateHasLedger,
  serviceTaskIsDisabled,
  serviceUnitBaseDirOf,
  serviceUnitLogPathOf,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_LOCK_FILE,
  SERVICE_SERVING_LOCK_FILE,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
  SERVICE_UNIT_ENV,
  systemdUnitDirectoryOf,
} from "./cloud/serviceProtocol.ts";
import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";

const HANDOFF_DELAY_MS = 2_000;
/**
 * Migrations count toward it and can scale with the database: tens of GB on a cold page cache
 * take minutes. A missed window rolls back the database, so the next attempt pays the same cost.
 */
const PREPARED_TIMEOUT_MS = 30 * 60_000;
const TERMINATE_GRACE_MS = 5_000;
// Keep SQLite startup and journaling from turning a full filesystem into a restart loop.
const MIN_SERVICE_START_FREE_BYTES = 64 * 1024 ** 2;
const DISK_SPACE_RETRY_MS = 30_000;
// A CLI command that has the database open finishes within the busy timeout servers use.
const DATABASE_LOCK_WAIT_MS = 5_000;
// A replacement started by a handoff waits up to two minutes for the stopping launcher.
const LOCK_RETRY_MS = 500;
const LOCK_ATTEMPTS = 240;
// Match contracts' SERVER_EXIT_CODE_STATE_DIR_OWNED without depending on Effect.
const STATE_DIR_OWNED_EXIT_CODE = 78;
const STATE_DIR_OWNER_POLL_MS = 30_000;

type TerminalStatus = "committed" | "rolled-back" | "failed";
type ChildRole = "active" | "trial" | "probation";

const DEFAULT_PROBATION_TIMING = {
  windowMs: 3 * 60_000,
  probeIntervalMs: 5_000,
  probeTimeoutMs: 5_000,
  continuousHealthyMs: 10_000,
  retryDelayMs: [5_000, 15_000] as readonly [number, number],
};

interface ProbationClock {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, ms: number) => NodeJS.Timeout;
  readonly clearTimeout: (timer: NodeJS.Timeout) => void;
}

interface ProbationHealth {
  nextProbeId: number;
  outstanding: number | undefined;
  consecutiveFailures: number;
  healthySince: number | undefined;
  lastHealthyAt: number | undefined;
}

const createProbationHealth = (): ProbationHealth => ({
  nextProbeId: 1,
  outstanding: undefined,
  consecutiveFailures: 0,
  healthySince: undefined,
  lastHealthyAt: undefined,
});

interface ManagedChild {
  readonly version: string;
  role: ChildRole;
  readonly process: NodeChildProcess.ChildProcess;
  readonly generation?: number;
  readonly health: ProbationHealth;
}

const runtimePaths = (baseDir: string, version: string) => {
  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const windows = process.platform === "win32";
  const primaryPath = NodePath.join(versionDir, windows ? "zxcz.exe" : "zxcz");
  const legacyPath = NodePath.join(versionDir, windows ? "t3.exe" : "t3");
  const entryPath =
    !NodeFS.existsSync(primaryPath) && NodeFS.existsSync(legacyPath) ? legacyPath : primaryPath;
  return {
    versionDir,
    entryPath,
    sentinelPath: NodePath.join(versionDir, ".install-complete"),
  };
};

const runtimeSpawnArguments = (paths: ReturnType<typeof runtimePaths>) => ({
  command: paths.entryPath,
  args: ["serve"],
});

function isRegularFile(fd: number): boolean {
  try {
    return NodeFS.fstatSync(fd).isFile();
  } catch {
    return false;
  }
}

const MAX_PENDING_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Node writes to a regular file synchronously, so a server whose output is the log file freezes
 * while the filesystem stalls one append. It gets a pipe instead, drained here without backpressure;
 * output beyond the cap is dropped while a write is stuck.
 */
function appendOutput(source: NodeJS.ReadableStream, fd: number): void {
  let pending: Array<Buffer> = [];
  let pendingBytes = 0;
  let writing = false;
  const flush = (): void => {
    writing = pending.length > 0;
    if (!writing) return;
    const chunk = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    // Best effort, like the launcher's own diagnostics: a failed append drops that output.
    NodeFS.write(fd, chunk, flush);
  };
  source.on("data", (chunk: Buffer) => {
    if (pendingBytes + chunk.length > MAX_PENDING_OUTPUT_BYTES) return;
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (!writing) flush();
  });
}

/**
 * The unit or launch agent that `t3 service install` wrote. Its program names
 * the runtime that ran the install, and a remote update never replaces it, so
 * after a commit the launcher points it at the committed runtime. Otherwise the
 * next start lands on a runtime that nothing in the service state records.
 */
export interface ServiceUnit {
  readonly path: string;
  /** systemd and Task Scheduler keep a loaded copy; launchd re-reads the plist at bootstrap. */
  readonly reload: () => Promise<void>;
}

const SCHTASKS = () => windowsSystem32Path(process.env, "schtasks.exe");

const runSchtasks = (...args: ReadonlyArray<string>) =>
  NodeUtil.promisify(NodeChildProcess.execFile)(SCHTASKS(), args, {
    windowsHide: true,
    timeout: 30_000,
  });

/**
 * Registering replaces the task, so one the CLI disabled to keep the service stopped is
 * registered disabled. The caller holds the unit lease, as the CLI does to disable it.
 */
export async function registerServiceTask(
  unitPath: string,
  taskName: string,
  schtasks: (...args: ReadonlyArray<string>) => Promise<{ readonly stdout: string }> = runSchtasks,
): Promise<void> {
  const register = (xmlPath: string) => schtasks("/Create", "/XML", xmlPath, "/TN", taskName, "/F");
  const registered = await schtasks("/Query", "/TN", taskName, "/XML");
  if (!serviceTaskIsDisabled(registered.stdout)) {
    await register(unitPath);
    return;
  }
  const disabledPath = `${unitPath}.${process.pid}.disabled`;
  try {
    const unit = decodeServiceUnit(await NodeFSP.readFile(unitPath));
    await NodeFSP.writeFile(disabledPath, encodeServiceTask(disabledServiceTask(unit)));
    await register(disabledPath);
  } finally {
    await NodeFSP.rm(disabledPath, { force: true });
  }
}

// The manager's environment can differ from the one it gives services (environment.d).
async function readSystemdUnitDirectory(): Promise<string | undefined> {
  try {
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
      "busctl",
      [
        "--user",
        "--json=short",
        "get-property",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "UnitPath",
      ],
      { timeout: 5_000 },
    );
    const { data } = JSON.parse(stdout) as { readonly data?: unknown };
    return Array.isArray(data) && data.every((entry) => typeof entry === "string")
      ? systemdUnitDirectoryOf(data)
      : undefined;
  } catch {
    return undefined;
  }
}

async function serviceUnitFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ServiceUnit | undefined> {
  const unitName = env[SERVICE_UNIT_ENV]?.trim();
  if (!unitName) return undefined;
  if (unitName.endsWith(".xml")) {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (!localAppData) return undefined;
    const path = NodePath.win32.join(localAppData, "t3code", unitName);
    const taskName = serviceTaskName(env.USERDOMAIN ?? "", env.USERNAME ?? "");
    return { path, reload: () => registerServiceTask(path, taskName) };
  }
  const home = env.HOME?.trim();
  if (!home) return undefined;
  if (unitName.endsWith(".plist")) {
    return {
      path: NodePath.join(home, "Library", "LaunchAgents", unitName),
      reload: () => Promise.resolve(),
    };
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const unitDir =
    (await readSystemdUnitDirectory()) ??
    NodePath.join(
      xdgConfigHome && NodePath.isAbsolute(xdgConfigHome)
        ? xdgConfigHome
        : NodePath.join(home, ".config"),
      "systemd",
      "user",
    );
  return {
    path: NodePath.join(unitDir, unitName),
    reload: async () => {
      await new Promise<void>((resolve, reject) => {
        NodeChildProcess.spawn("systemctl", ["--user", "daemon-reload"], {
          stdio: "ignore",
          timeout: 30_000,
        })
          .once("error", reject)
          .once("exit", (code, signal) =>
            code === 0
              ? resolve()
              : reject(new Error(`systemctl --user daemon-reload exited with ${code ?? signal}`)),
          );
      });
      await new Promise<void>((resolve) => {
        NodeChildProcess.spawn("/bin/sh", ["-c", RESTORE_OOMD_WATCH_SCRIPT], {
          stdio: "ignore",
          timeout: 30_000,
        })
          .once("error", () => resolve())
          .once("exit", () => resolve());
      });
    },
  };
}

// systemd's ExecStart value, or the plist string or task argument before __service-launcher.
// Only the version segment changes, so quoted or escaped paths stay as rendered.
// The launch agent's PATH names a versions directory without the executable; leave it.
const SERVICE_UNIT_PROGRAMS = [
  /^(ExecStart=.*?[\\/]runtime[\\/]versions[\\/])([^\\/\s"]+)([\\/])(?:zxcz|t3)(?=["\s])()/m,
  /(<string>[^<]*?[\\/]runtime[\\/]versions[\\/])([^\\/<]+)([\\/])(?:zxcz|t3)(<\/string>\s*<string>__service-launcher<\/string>)/,
  /(<Arguments>--headless "[^"<]*?[\\/]runtime[\\/]versions[\\/])([^\\/"<]+)([\\/])(?:zxcz|t3)\.exe(" "__service-launcher")/,
] as const;

/**
 * The unit contents with their program pointed at `version`'s runtime. A unit
 * already at that version or a newer one is returned unchanged: `zxcz update`
 * may have repointed it to a later version while this commit was in flight.
 */
export function repointServiceUnit(
  contents: string,
  version: string,
  executableName = "zxcz",
): string {
  for (const program of SERVICE_UNIT_PROGRAMS) {
    const match = program.exec(contents);
    if (match === null) continue;
    const [, prefix = "", current = "", sep = "", tail = ""] = match;
    if (isExactServiceVersion(current) && compareExactServiceVersions(current, version) >= 0) {
      return contents;
    }
    const targetName =
      program.source.includes("\\.exe") && !executableName.toLowerCase().endsWith(".exe")
        ? `${executableName}.exe`
        : executableName;
    return contents.replace(program, () => `${prefix}${version}${sep}${targetName}${tail}`);
  }
  return contents;
}

const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
const SERVICE_LOG_CHECK_INTERVAL_MS = 10 * 60_000;

/**
 * The service manager holds the log open for appending, so it is copied aside and emptied in
 * place rather than renamed. The copy is best effort: on a full disk the truncate frees space.
 */
async function boundServiceLog(logPath: string): Promise<void> {
  const size = await NodeFSP.stat(logPath).then(
    (stats) => stats.size,
    () => 0,
  );
  if (size <= SERVICE_LOG_MAX_BYTES) return;
  const archivePath = `${logPath}.1`;
  const pendingArchivePath = `${archivePath}.tmp`;
  await NodeFSP.copyFile(logPath, pendingArchivePath)
    .then(() => NodeFSP.rename(pendingArchivePath, archivePath))
    .catch(() => NodeFSP.rm(pendingArchivePath, { force: true }).catch(() => undefined));
  await NodeFSP.truncate(logPath, 0).catch(() => undefined);
}

async function serviceLogPath(
  options: LauncherOptions,
  serviceUnit: ServiceUnit | undefined,
): Promise<string | undefined> {
  if (options.logFile !== undefined) return options.logFile;
  if (serviceUnit === undefined) return undefined;
  const contents = await NodeFSP.readFile(serviceUnit.path)
    .then(decodeServiceUnit)
    .catch(() => undefined);
  return contents === undefined ? undefined : serviceUnitLogPathOf(contents);
}

const DB_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER = ".restore-pending";
const BACKUP_MANIFEST = "manifest.json";

const databaseBackupDir = (baseDir: string, updateId: string) =>
  NodePath.join(baseDir, "runtime", "db-backup", updateId);

const databaseBackupFile = (backupDir: string, suffix: (typeof DB_FILE_SUFFIXES)[number]) =>
  NodePath.join(backupDir, suffix === "" ? "database" : `database${suffix}`);

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

const MANAGED_SERVICE_ENV_NAMES = new Set([
  "PATH",
  "ZXCZ_HOME",
  "T3CODE_HOME",
  "ZXCZ_INSTALL_BIN_DIR",
  "T3CODE_INSTALL_BIN_DIR",
  SERVICE_UNIT_ENV,
  SERVICE_LAUNCHER_CONTEXT_ENV,
]);

export async function readServiceEnvironment(
  baseDir: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const environment = { ...inherited };
  let contents: string;
  try {
    contents = await NodeFSP.readFile(NodePath.join(baseDir, SERVICE_ENV_FILE), "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return environment;
    throw cause;
  }
  const parsedEntries = Object.entries(NodeUtil.parseEnv(contents)).filter(
    ([name]) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !MANAGED_SERVICE_ENV_NAMES.has(name.toUpperCase()),
  );
  const fileEnv: Record<string, string | undefined> = Object.fromEntries(parsedEntries);
  for (const [name, value] of parsedEntries) {
    environment[name] = value;
  }
  // Ensure a non-blank service.env entry is not shadowed by an inherited counterpart.
  for (const [name, value] of parsedEntries) {
    if (value === undefined || value.trim() === "") continue;
    if (name.startsWith("ZXCZ_")) {
      const legacyName = `T3CODE_${name.slice("ZXCZ_".length)}`;
      if (!Object.hasOwn(fileEnv, legacyName)) delete environment[legacyName];
    } else if (name.startsWith("T3CODE_")) {
      const zxczName = `ZXCZ_${name.slice("T3CODE_".length)}`;
      if (!Object.hasOwn(fileEnv, zxczName)) delete environment[zxczName];
    }
  }
  return environment;
}

// Opened read-write: Windows refuses to flush a handle without write access.
async function syncFile(filePath: string): Promise<void> {
  const handle = await NodeFSP.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Fsync makes renames durable; Windows returns EPERM and NTFS journals them itself.
async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

function runCp(args: ReadonlyArray<string>, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile("cp", args, { signal }, (error) => resolve(error === null));
  });
}

// macOS fs.copyFile clone flags fall back to full copies.
async function copyDatabaseFile(
  source: string,
  destination: string,
  signal?: AbortSignal,
  fallback: (source: string, destination: string) => Promise<void> = NodeFSP.copyFile,
): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  // cp -c replaces files and breaks hard links; copy into hard-linked destinations instead.
  const hardLinked =
    platform === "darwin" &&
    ((await NodeFSP.stat(destination).catch(() => undefined))?.nlink ?? 1) > 1;
  const args =
    platform === "darwin" && !hardLinked
      ? ["-c", source, destination]
      : platform === "linux"
        ? ["--reflink=auto", source, destination]
        : undefined;
  if (args !== undefined && (await runCp(args, signal))) return;
  signal?.throwIfAborted();
  await fallback(source, destination);
}

const GIB = 1024 ** 3;
// Cloned backups still need headroom for trial writes and migrations to diverge.
const CLONED_BACKUP_MIN_HEADROOM_BYTES = GIB;
const CLONED_BACKUP_HEADROOM_FRACTION = 0.1;
// While the online backup holds its snapshot, the live WAL and its copy can each reach the server's 128 MiB gate.
const ONLINE_BACKUP_WAL_HEADROOM_BYTES = 2 * 128 * 1024 ** 2;

async function statDatabaseFiles(dbPath: string): Promise<ReadonlyArray<NodeFS.Stats>> {
  const stats: Array<NodeFS.Stats> = [];
  for (const suffix of DB_FILE_SUFFIXES) {
    const stat = await NodeFSP.stat(`${dbPath}${suffix}`).catch((cause: unknown) => {
      if (suffix !== "" && (cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw cause;
    });
    if (stat !== undefined) stats.push(stat);
  }
  return stats;
}

async function cloneDatabaseFile(source: string, destination: string): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  if (platform === "linux") return runCp(["--reflink=always", source, destination]);
  if (platform === "darwin") {
    // cp -c silently copies across volumes. Restrict it to the same APFS volume.
    const directory = NodePath.dirname(destination);
    const [file, target, targetFs, systemFs] = await Promise.all([
      NodeFSP.stat(source),
      NodeFSP.stat(directory),
      NodeFSP.statfs(directory),
      NodeFSP.statfs("/"),
    ]);
    return (
      targetFs.type === systemFs.type &&
      file.dev === target.dev &&
      (await runCp(["-c", source, destination]))
    );
  }
  return false;
}

async function backupCanClone(dbPath: string, backupRoot: string): Promise<boolean> {
  const name = `.clone-probe-${NodeCrypto.randomUUID()}`;
  const probes: string[] = [];
  try {
    for (const suffix of DB_FILE_SUFFIXES) {
      const source = `${dbPath}${suffix}`;
      if (suffix !== "" && !(await pathExists(source))) continue;
      const backup = NodePath.join(backupRoot, `${name}${suffix}`);
      const restore = NodePath.join(
        NodePath.dirname(await resolveSqlitePath(source)),
        `${name}${suffix}`,
      );
      probes.push(backup, restore);
      if (!(await cloneDatabaseFile(source, backup))) return false;
      // On Btrfs, the restored file inherits the destination directory's copy-on-write mode.
      if (!(await cloneDatabaseFile(backup, restore))) return false;
    }
    return true;
  } finally {
    for (const probe of probes) {
      await NodeFSP.rm(probe, { force: true }).catch(() => undefined);
    }
  }
}

export interface BackupSpaceProbe {
  readonly readFreeBytes: (directory: string) => Promise<number>;
  readonly canClone: (dbPath: string, backupRoot: string) => Promise<boolean>;
  readonly cloneFile: (source: string, destination: string) => Promise<boolean>;
}

const filesystemBackupSpaceProbe: BackupSpaceProbe = {
  readFreeBytes: async (directory) => {
    const stats = await NodeFSP.statfs(directory);
    return stats.bavail * stats.bsize;
  },
  canClone: backupCanClone,
  cloneFile: cloneDatabaseFile,
};

// A killed launcher skips the backup's cleanup, and retries only clear their own update's copy.
// Update requests are refused while one is pending, so no staging directory is still in use here.
async function removeAbandonedBackupCopies(backupRoot: string): Promise<void> {
  for (const entry of await NodeFSP.readdir(backupRoot)) {
    if (!entry.endsWith(".staging")) continue;
    await NodeFSP.rm(NodePath.join(backupRoot, entry), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

/** Check before stopping the server so full disks refuse updates without an outage. */
export async function databaseBackupBlocker(
  baseDir: string,
  configuredPath: string,
  probe: Partial<BackupSpaceProbe> = {},
  requireRestoreSpace = false,
): Promise<string | undefined> {
  const { readFreeBytes, canClone } = { ...filesystemBackupSpaceProbe, ...probe };
  const dbPath = await resolveSqlitePath(configuredPath);
  const backupRoot = NodePath.join(baseDir, "runtime", "db-backup");
  await NodeFSP.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  if (await isNoCopyOnWrite(dbPath)) await markNoCopyOnWrite(backupRoot);
  await removeAbandonedBackupCopies(backupRoot);
  const [files, free] = await Promise.all([statDatabaseFiles(dbPath), readFreeBytes(backupRoot)]);
  const size = files.reduce((total, file) => total + file.size, 0);
  let fullCopyBytes = size * 1.05 + ONLINE_BACKUP_WAL_HEADROOM_BYTES;
  const gb = (bytes: number) => (bytes / GIB).toFixed(1);
  if (requireRestoreSpace) {
    // Restore replaces files one at a time, with the backup still present.
    const largestFile = Math.max(...files.map((file) => file.size));
    const databaseDir = NodePath.dirname(dbPath);
    const [database, backup] = await Promise.all([
      NodeFSP.stat(databaseDir),
      NodeFSP.stat(backupRoot),
    ]);
    if (database.dev === backup.dev) {
      fullCopyBytes += largestFile;
    } else {
      const restoreFree = await readFreeBytes(databaseDir);
      if (restoreFree < largestFile) {
        return `Not enough free disk space to restore the database if the update fails: ${gb(largestFile)} GB needed, ${gb(restoreFree)} GB free. Free up disk space and try again. The server was not stopped.`;
      }
    }
  }
  if (free >= fullCopyBytes) return undefined;
  const clonedBytes = Math.max(
    CLONED_BACKUP_MIN_HEADROOM_BYTES,
    size * CLONED_BACKUP_HEADROOM_FRACTION,
  );
  const needed = (await canClone(dbPath, backupRoot)) ? clonedBytes : fullCopyBytes;
  if (free >= needed) return undefined;
  return `Not enough free disk space to back up the database before updating: ${gb(needed)} GB needed, ${gb(free)} GB free. Free up disk space and try again. The server was not stopped.`;
}

// A child-process copy: closing any descriptor this process opens on the database drops the snapshot's POSIX locks.
async function copyWithoutOpening(source: string, destination: string): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  if (process.platform === "win32") return NodeFSP.copyFile(source, destination);
  if (!(await runCp([source, destination]))) throw new Error(`cp ${source} failed.`);
}

// Copies the main file while the server runs; an open read transaction stops SQLite resetting the WAL,
// which `finish` copies after the stop and which overrides any page the copy caught mid-checkpoint.
// `-shm` is left out: its backfill count would make SQLite trust those pages. Past the WAL size gate,
// a write-heavy server's new writes wait, uncommitted, until the server stops.
async function startOnlineDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
  probe: Partial<BackupSpaceProbe> = {},
): Promise<(() => Promise<void>) | undefined> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (await pathExists(backupDir)) return undefined;
  const { canClone } = { ...filesystemBackupSpaceProbe, ...probe };
  const dbPath = await resolveSqlitePath(pending.dbPath);
  if (await canClone(dbPath, NodePath.dirname(backupDir)).catch(() => true)) return undefined;
  const NodeSqlite = await import("node:sqlite").catch(() => undefined);
  if (NodeSqlite === undefined) return undefined;

  const stagingDir = `${backupDir}.staging`;
  const discardStaging = () =>
    NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  const fallBack = async (cause: unknown) => {
    await discardStaging();
    process.stderr.write(
      `[service-launcher] Copying the database while the server runs failed; backing it up offline: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    return undefined;
  };
  let snapshot: InstanceType<typeof NodeSqlite.DatabaseSync> | undefined;
  const release = () => {
    try {
      snapshot?.close();
    } catch {}
    snapshot = undefined;
  };
  try {
    await discardStaging();
    await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
    snapshot = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const mode = String(snapshot.prepare("PRAGMA journal_mode").get()?.journal_mode);
    if (mode.toLowerCase() !== "wal") throw new Error(`journal_mode is ${mode}, not wal.`);
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    const mainCopy = databaseBackupFile(stagingDir, "");
    await copyWithoutOpening(dbPath, mainCopy);
    await syncFile(mainCopy);
  } catch (cause) {
    release();
    return fallBack(cause);
  }
  return async () => {
    try {
      const wal = `${dbPath}-wal`;
      if (!(await pathExists(wal)))
        throw new Error("the WAL disappeared while the snapshot was open.");
      const walCopy = databaseBackupFile(stagingDir, "-wal");
      await copyWithoutOpening(wal, walCopy);
      await syncFile(walCopy);
      release();
      await NodeFSP.rename(stagingDir, backupDir);
      await syncDirectory(NodePath.dirname(backupDir));
    } catch (cause) {
      release();
      await fallBack(cause);
    }
  };
}

// Preserve completed backups; restarted trials may already have changed the live database.
async function fingerprintDatabaseFile(file: string, signal?: AbortSignal) {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(file, signal === undefined ? {} : { signal })) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function verifyDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
): Promise<string> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  const manifest: unknown = JSON.parse(
    await NodeFSP.readFile(NodePath.join(backupDir, BACKUP_MANIFEST), "utf8"),
  );
  const mainTarget = await resolveSqlitePath(pending.dbPath);
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("updateId" in manifest) ||
    manifest.updateId !== pending.id ||
    !("dbPath" in manifest) ||
    manifest.dbPath !== mainTarget ||
    !("files" in manifest) ||
    !Array.isArray(manifest.files) ||
    manifest.files.length !== DB_FILE_SUFFIXES.length
  )
    throw new Error("The update backup manifest does not match the selected database.");

  for (const [index, suffix] of DB_FILE_SUFFIXES.entries()) {
    const file = databaseBackupFile(backupDir, suffix);
    const digest: unknown = manifest.files[index];
    if (digest === null && !(await pathExists(file))) continue;
    if (
      typeof digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(digest) ||
      !(await NodeFSP.lstat(file)).isFile() ||
      (await fingerprintDatabaseFile(file)) !== digest
    )
      throw new Error("A file in the update backup is invalid.");
  }
  return mainTarget;
}

// A read transaction stops another process (a CLI command) closing the database from
// checkpointing past the snapshot and deleting the WAL mid-copy. Leave out `-shm`, as the online
// backup does: its backfill count could make SQLite trust pages the copy caught mid-checkpoint.
async function openDatabaseSnapshot(
  dbPath: string,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const snapshot = new DatabaseSync(dbPath, { readOnly: true });
  try {
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    return snapshot;
  } catch (cause) {
    snapshot.close();
    // SQLITE_NOTADB: nothing SQLite can lock, so copy the files as they are.
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 26) return undefined;
    throw cause;
  }
}

async function backupDatabaseOnce(
  baseDir: string,
  pending: PendingServiceUpdate,
  signal: AbortSignal,
): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  if (await pathExists(backupDir)) return;

  const stagingDir = `${backupDir}.staging`;
  await NodeFSP.rm(stagingDir, { recursive: true, force: true });
  await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  try {
    const strict = pending.capability === PROBATION_CAPABILITY;
    // SQLite keeps -wal and -shm beside the resolved file, not beside a symlink to it.
    const dbPath = strict
      ? await resolveSqlitePath(pending.dbPath)
      : await NodeFSP.realpath(pending.dbPath);
    const snapshot =
      strict && !(await pathExists(dbPath)) ? undefined : await openDatabaseSnapshot(dbPath);
    const files: Array<string | null> = [];
    try {
      for (const suffix of DB_FILE_SUFFIXES) {
        signal.throwIfAborted();
        if (suffix === "-shm" && snapshot !== undefined) {
          if (strict) files.push(null);
          continue;
        }
        const source = `${dbPath}${suffix}`;
        if ((strict || suffix !== "") && !(await pathExists(source))) {
          files.push(null);
          continue;
        }
        const destination = databaseBackupFile(stagingDir, suffix);
        await copyDatabaseFile(
          source,
          destination,
          signal,
          snapshot === undefined ? undefined : copyWithoutOpening,
        );
        await syncFile(destination);
        if (strict) files.push(await fingerprintDatabaseFile(destination, signal));
      }
    } finally {
      snapshot?.close();
    }
    if (strict) {
      await replaceFileDurably(
        NodePath.join(stagingDir, BACKUP_MANIFEST),
        JSON.stringify({ updateId: pending.id, dbPath, files }),
      );
    }
    await syncDirectory(stagingDir);
    await NodeFSP.rename(stagingDir, backupDir);
    await syncDirectory(NodePath.dirname(backupDir));
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

const restoreMarkerPath = (baseDir: string, updateId: string) =>
  NodePath.join(databaseBackupDir(baseDir, updateId), RESTORE_MARKER);

const databaseRestorePending = (baseDir: string, pending: PendingServiceUpdate) =>
  pathExists(restoreMarkerPath(baseDir, pending.id));

// Mark before live writes so recovery cannot boot a partial restore.
async function markDatabaseRestorePending(backupDir: string): Promise<void> {
  const markerPath = NodePath.join(backupDir, RESTORE_MARKER);
  if (!(await pathExists(markerPath))) {
    const handle = await NodeFSP.open(markerPath, "wx", 0o600);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(backupDir);
  }
}

// SQLite puts sidecars beside the resolved file. Follow links even if a crashed copy left it missing.
async function resolveSqlitePath(path: string): Promise<string> {
  let current = path;
  for (let hops = 0; hops < 40; hops++) {
    try {
      return await NodeFSP.realpath(current);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    const link = await NodeFSP.readlink(current).catch((cause: unknown) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EINVAL") return undefined;
      throw cause;
    });
    if (link === undefined) {
      const parent = await NodeFSP.realpath(NodePath.dirname(current)).catch((cause: unknown) => {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
        return undefined;
      });
      return parent === undefined ? current : NodePath.join(parent, NodePath.basename(current));
    }
    // Do not normalize .. before following directory symlinks; match filesystem resolution.
    current = NodePath.isAbsolute(link)
      ? link
      : `${await NodeFSP.realpath(NodePath.dirname(current))}${NodePath.sep}${link}`;
  }
  throw new Error(`Too many symbolic links resolving ${path}.`);
}

// SQLite lets a database leave WAL mode only when no other connection holds state for it. One
// that is open but has not read yet does not count: under exclusive locking mode, which keeps
// the lock with no gap, it waits on its busy timeout and continues on the restored file.
// "busy": another process keeps the database open. undefined: SQLite cannot lock it at all.
async function lockDatabase(dbPath: string): Promise<(() => void) | "busy" | undefined> {
  if (!(await pathExists(dbPath))) return undefined;
  const NodeSqlite = await import("node:sqlite").catch(() => undefined);
  if (NodeSqlite === undefined) return undefined;
  const deadline = performance.now() + DATABASE_LOCK_WAIT_MS;
  for (;;) {
    let db: InstanceType<typeof NodeSqlite.DatabaseSync> | undefined;
    try {
      const opened = new NodeSqlite.DatabaseSync(dbPath);
      db = opened;
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode === "delete") {
        // A database that was already in rollback-journal mode is not locked until here.
        db.exec("BEGIN EXCLUSIVE");
        return () => opened.close();
      }
      db.close();
    } catch (error) {
      db?.close();
      // SQLITE_BUSY and SQLITE_LOCKED; node:sqlite reports extended codes whose low byte is the primary code.
      const code = (error as { readonly errcode?: unknown }).errcode;
      if (typeof code !== "number" || ((code & 0xff) !== 5 && (code & 0xff) !== 6))
        return undefined;
    }
    if (performance.now() >= deadline) return "busy";
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The lock on the staged copy can leave a journal that SQLite would replay over the next copy.
async function removeStagedRestore(staged: string): Promise<void> {
  for (const suffix of [...DB_FILE_SUFFIXES, "-journal"]) {
    await NodeFSP.rm(`${staged}${suffix}`, { force: true });
  }
}

// The update's id keeps the cleanup from removing a file this restore did not create.
const stagedRestorePath = async (pending: PendingServiceUpdate) =>
  `${await resolveSqlitePath(pending.dbPath)}.restore-${pending.id}`;

// Fold the backup's WAL into the staged copy, so the restored database is one file. A process
// that still has the old files open can delete `<db>-wal` by path when it closes.
async function applyStagedWal(staged: string): Promise<void> {
  const NodeSqlite = await import("node:sqlite");
  const db = new NodeSqlite.DatabaseSync(staged);
  try {
    const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (result?.busy !== 0) throw new Error(`Could not apply the WAL to ${staged}.`);
  } finally {
    db.close();
  }
  // The last connection to close deletes the WAL and its index. SQLite leaves an empty WAL
  // beside a database that is not in WAL mode; that file holds nothing.
  const left = await NodeFSP.stat(`${staged}-wal`).catch(() => undefined);
  if (left !== undefined && left.size > 0) throw new Error(`The WAL beside ${staged} remained.`);
  for (const suffix of ["-wal", "-shm"] as const) {
    await NodeFSP.rm(`${staged}${suffix}`, { force: true });
  }
}

// Copying over files another process holds lets it write stale pages into the restore. Under
// SQLite's lock no such process exists, so copy in place. Otherwise rename new files into place:
// the holder keeps the old inodes, and SQLite skips its close-time checkpoint and WAL delete
// once the file it opened has moved.
async function restoreDatabaseBackup(
  baseDir: string,
  pending: PendingServiceUpdate,
  space: Partial<BackupSpaceProbe> = {},
): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, pending.id);
  const strict = pending.capability === PROBATION_CAPABILITY;
  if (!strict && !(await pathExists(backupDir))) return;

  const mainTarget = strict
    ? await verifyDatabaseBackup(baseDir, pending)
    : await resolveSqlitePath(pending.dbPath);
  const mainBackup = databaseBackupFile(backupDir, "");
  const directories = new Set([NodePath.dirname(pending.dbPath), NodePath.dirname(mainTarget)]);
  const removeSidecars = async () => {
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      await NodeFSP.rm(`${mainTarget}${suffix}`, { force: true });
      await NodeFSP.rm(`${pending.dbPath}${suffix}`, { force: true });
    }
  };
  await markDatabaseRestorePending(backupDir);
  if (!(await pathExists(mainBackup))) {
    if (strict) {
      await NodeFSP.rm(mainTarget, { force: true });
      if (pending.dbPath !== mainTarget) await NodeFSP.rm(pending.dbPath, { force: true });
      await removeSidecars();
      for (const directory of directories) await syncDirectory(directory);
      return;
    }
    throw new Error(
      `Cannot restore ${mainTarget}. The main database is missing from ${backupDir}. Stop the service and preserve that folder, ${mainTarget}, and its -wal and -shm files. Recover the matching backup before restarting.`,
    );
  }
  const walBackup = databaseBackupFile(backupDir, "-wal");
  const staged = await stagedRestorePath(pending);
  await removeStagedRestore(staged);
  const { readFreeBytes, cloneFile } = { ...filesystemBackupSpaceProbe, ...space };
  const copyOrClone = async (source: string, destination: string) => {
    if (!strict) {
      await copyDatabaseFile(source, destination);
      return;
    }
    const size = (await NodeFSP.stat(source)).size;
    if ((await readFreeBytes(NodePath.dirname(destination))) >= size) {
      await copyDatabaseFile(source, destination);
    } else if (!(await cloneFile(source, destination))) {
      throw new Error("Insufficient disk space to restore the SQLite backup.");
    }
  };

  // Windows file locks are mandatory, and this lock is untested there: copy in place as before.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const lock = process.platform === "win32" ? undefined : await lockDatabase(mainTarget);
  if (lock !== "busy") {
    const copyWal = async () => {
      if (!(await pathExists(walBackup))) return;
      await copyDatabaseFile(walBackup, `${mainTarget}-wal`);
      // Sync the WAL under the lock: once released, a process that writes and closes deletes it.
      await syncFile(`${mainTarget}-wal`);
    };
    try {
      await removeSidecars();
      if (strict) {
        try {
          await copyOrClone(mainBackup, staged);
          await syncFile(staged);
          if (await pathExists(walBackup)) {
            await copyOrClone(walBackup, `${staged}-wal`);
            await syncFile(`${staged}-wal`);
            await NodeFSP.rename(`${staged}-wal`, `${mainTarget}-wal`);
          }
          await NodeFSP.rename(staged, mainTarget);
        } catch (error) {
          await removeStagedRestore(staged).catch(() => undefined);
          throw error;
        }
      } else if (lock === undefined) {
        // SQLite could not take a lock (not a database, a full disk), and nothing shows another
        // process: copy in place as before. The rename below needs room for a second copy.
        await copyDatabaseFile(mainBackup, mainTarget);
        await copyWal();
      } else {
        // The main file goes last: a copy that falls back to this process closes a descriptor
        // on it, which drops the lock, and macOS `cp -c` replaces the file the lock is on.
        // Empty the old file first, so the WAL has the space a main-file-first copy frees. Not
        // on macOS: a connection left on an emptied old file would delete the WAL beside it.
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
        if (process.platform !== "darwin") await runCp(["/dev/null", mainTarget]);
        await copyWal();
        await copyDatabaseFile(mainBackup, mainTarget);
      }
    } finally {
      lock?.();
    }
    if (!strict) await syncFile(mainTarget);
    for (const directory of directories) await syncDirectory(directory);
    return;
  }

  // Match the live file's mode and btrfs No_COW flag, which a copy in place keeps.
  const { mode } = await NodeFSP.stat(mainTarget);
  await NodeFSP.writeFile(staged, "", { flag: "wx", mode: mode & 0o777 });
  await setNoCopyOnWrite(staged, await isNoCopyOnWrite(mainTarget));
  try {
    await copyOrClone(mainBackup, staged);
    // Creation applies the umask and a fallback copy takes the backup's mode.
    await NodeFSP.chmod(staged, mode & 0o777);
    if (await pathExists(walBackup)) {
      await copyOrClone(walBackup, `${staged}-wal`);
      await applyStagedWal(staged);
    }
    await syncFile(staged);
    // The lock follows the file through the rename: a process that opens the restored database
    // waits until the leftovers below are gone, so the cleanup cannot remove a WAL it started.
    const unlockStaged = await lockDatabase(staged);
    if (typeof unlockStaged !== "function") throw new Error(`Could not lock ${staged}.`);
    try {
      // Rename into the symlink target; renaming over the link would replace it. The trial's
      // database stays in place until here, so no process finds the path empty and creates one.
      await NodeFSP.rename(staged, mainTarget);
      // The trial's WAL and journal would replay into the restored database.
      await removeSidecars();
    } finally {
      unlockStaged();
    }
  } catch (error) {
    // A leftover copy would hold the free space the next start waits for. The retry starts over.
    await removeStagedRestore(staged).catch(() => undefined);
    throw error;
  }
  for (const directory of directories) await syncDirectory(directory);
}

async function discardDatabaseBackup(baseDir: string, updateId: string): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, updateId);
  if (!(await pathExists(backupDir))) return;
  await NodeFSP.rm(backupDir, { recursive: true, force: true });
  await syncDirectory(NodePath.dirname(backupDir));
}

const serviceLedgerMarkerPath = (filePath: string) =>
  NodePath.join(NodePath.dirname(filePath), SERVICE_LEDGER_MARKER);

async function inspectServiceState(filePath: string) {
  const markerPath = serviceLedgerMarkerPath(filePath);
  // Read the marker last so read-only observers see decisions published during their read.
  const primary = await readStateContents(filePath);
  const marker = await readStateContents(markerPath);
  const state =
    primary === undefined
      ? undefined
      : (parseServiceState(primary) ?? adoptLegacyServiceState(primary));
  const ledger =
    marker !== undefined && serviceStateHasLedger(marker) ? parseServiceState(marker) : undefined;
  const primaryIsLedger = primary !== undefined && serviceStateHasLedger(primary);
  if (
    state !== undefined &&
    !primaryIsLedger &&
    marker !== undefined &&
    !(state.revision === 0 && ledger?.revision === 1)
  ) {
    throw new Error(
      "The service recovery ledger was replaced. Repair it before starting the server.",
    );
  }
  // Before revisions, the marker was already published first.
  if (
    marker !== undefined &&
    ledger !== undefined &&
    (ledger.revision ?? 0) >= (state?.revision ?? 0)
  ) {
    return {
      state: ledger,
      repair: primary === marker ? undefined : ([filePath, marker] as const),
    };
  }
  if (state !== undefined) {
    return {
      state,
      repair: primaryIsLedger && primary !== marker ? ([markerPath, primary] as const) : undefined,
    };
  }
  if (primary === undefined && marker === undefined) return undefined;
  throw new Error("Service state is invalid or unsupported.");
}

async function requireServiceState(
  filePath: string,
  selectionLocked = false,
): Promise<ServiceState> {
  const copies = await inspectServiceState(filePath);
  if (copies === undefined) {
    throw new Error("The service state file is missing.");
  }
  if (copies.repair !== undefined) {
    if (selectionLocked) await replaceFileDurably(...copies.repair);
    else {
      const release = await acquireServiceSelectionLock(filePath);
      try {
        return await requireServiceState(filePath, true);
      } finally {
        release();
      }
    }
  }
  return copies.state;
}

export async function readServiceState(filePath: string): Promise<ServiceState> {
  return requireServiceState(filePath);
}

// An older coordinator can write protocol 2 beside a newer runtime. Adopt
// only its install record, in memory: rewriting it outside the selection lock
// could replace state a concurrent install wrote after this read.
function adoptLegacyServiceState(contents: string): ServiceState | undefined {
  const legacy = parseLegacyServiceState(contents);
  return legacy && { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: legacy.activeVersion };
}

// Runtime writers hold the selection lock through both publications.
export async function writeServiceState(filePath: string, state: ServiceState): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  const { revision: _, ...intent } = state;
  let serialized = serializeServiceState(intent);
  if (serviceStateHasLedger(serialized)) {
    const current = (await inspectServiceState(filePath))?.state;
    const revision = (current?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) throw new Error("Service ledger revision exhausted.");
    if (
      revision === 1 &&
      current !== undefined &&
      !serviceStateHasLedger(serializeServiceState(current))
    ) {
      // Identify the predecessor of the first marker so an old installer overwrite still fails closed.
      await replaceFileDurably(filePath, serializeServiceState({ ...current, revision: 0 }));
    }
    serialized = serializeServiceState({ ...intent, revision });
    await replaceFileDurably(serviceLedgerMarkerPath(filePath), serialized);
  }
  await replaceFileDurably(filePath, serialized);
}

export async function readServiceUpdateLedger(filePath: string): Promise<ServiceState | undefined> {
  return (await inspectServiceState(filePath))?.state;
}

export async function clearServiceQuarantine(filePath: string, version: string): Promise<boolean> {
  const release = await acquireServiceSelectionLock(filePath);
  try {
    const state = await readServiceUpdateLedger(filePath);
    if (state?.update?.status === "pending") throw new Error("A server update is still pending.");
    if (state?.quarantine?.[version] === undefined) return false;
    const quarantine = { ...state.quarantine };
    delete quarantine[version];
    await writeServiceState(filePath, { ...state, quarantine });
    return true;
  } finally {
    release();
  }
}

async function replaceFileDurably(filePath: string, contents: string | Uint8Array): Promise<void> {
  const directory = NodePath.dirname(filePath);
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await NodeFSP.rename(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function readStateContents(statePath: string): Promise<string | undefined> {
  return NodeFSP.readFile(statePath, "utf8").catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });
}

/** The runtime the service unit starts, else the newest complete one. */
async function installedRuntimeVersion(
  baseDir: string,
  serviceUnit: ServiceUnit | undefined,
): Promise<string | undefined> {
  const unit =
    serviceUnit &&
    (await NodeFSP.readFile(serviceUnit.path)
      .then(decodeServiceUnit)
      .catch(() => undefined));
  const unitVersion =
    unit === undefined
      ? undefined
      : SERVICE_UNIT_PROGRAMS.map((program) => program.exec(unit)?.[2]).find(
          (version) => version !== undefined,
        );
  if (
    unitVersion !== undefined &&
    isExactServiceVersion(unitVersion) &&
    (await runtimeExists(baseDir, unitVersion))
  ) {
    return unitVersion;
  }
  const entries = await NodeFSP.readdir(NodePath.join(baseDir, "runtime", "versions")).catch(
    () => [],
  );
  let newest: string | undefined;
  for (const version of entries) {
    if (
      isExactServiceVersion(version) &&
      (newest === undefined || compareExactServiceVersions(version, newest) > 0) &&
      (await runtimeExists(baseDir, version))
    ) {
      newest = version;
    }
  }
  return newest;
}

// Without the state file every start would fail; select the installed runtime again.
async function recoverServiceState(
  baseDir: string,
  statePath: string,
  serviceUnit: ServiceUnit | undefined,
): Promise<ServiceState> {
  const release = await acquireServiceSelectionLock(statePath);
  try {
    const copies = await inspectServiceState(statePath);
    if (copies !== undefined) {
      if (copies.repair !== undefined) await replaceFileDurably(...copies.repair);
      return copies.state;
    }
    const activeVersion = await installedRuntimeVersion(baseDir, serviceUnit);
    if (activeVersion === undefined) {
      throw new Error("Service state is missing and no installed runtime was found.");
    }
    const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion } as const;
    await writeServiceState(statePath, state);
    return state;
  } finally {
    release();
  }
}

async function runtimeExists(baseDir: string, version: string): Promise<boolean> {
  const paths = runtimePaths(baseDir, version);
  try {
    const [entry, sentinel] = await Promise.all([
      NodeFSP.stat(paths.entryPath),
      NodeFSP.readFile(paths.sentinelPath, "utf8"),
    ]);
    return entry.isFile() && sentinel.trim() === version;
  } catch {
    return false;
  }
}

function terminalUpdate<S extends TerminalStatus>(input: {
  readonly pending: PendingServiceUpdate;
  readonly status: S;
  readonly reason?: string;
}): Exclude<ServiceUpdateRecord, PendingServiceUpdate> & { readonly status: S } {
  return {
    id: input.pending.id,
    fromVersion: input.pending.fromVersion,
    targetVersion: input.pending.targetVersion,
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

function sendMessage(
  child: NodeChildProcess.ChildProcess,
  message: ServiceLauncherParentMessage,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.connected || child.send === undefined) {
      reject(new Error("service child IPC is disconnected."));
      return;
    }
    const timeout = setTimeout(() => reject(new Error("Service child IPC send timed out.")), 5_000);
    timeout.unref();
    try {
      child.send(message, (error) => {
        clearTimeout(timeout);
        if (error === null) resolve();
        else reject(error);
      });
    } catch (cause) {
      clearTimeout(timeout);
      reject(cause);
    }
  });
}

function waitForExit(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function terminateChild(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
  overIpc: boolean,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (overIpc) {
    await sendMessage(child, { type: "stop" }).catch(() => child.kill(signal));
  } else {
    child.kill(signal);
  }
  const force = setTimeout(() => child.kill("SIGKILL"), TERMINATE_GRACE_MS);
  try {
    await waitForExit(child);
  } finally {
    clearTimeout(force);
  }
}

/** Task Scheduler names are machine-wide, so each Windows account runs its own task. */
export const serviceTaskName = (domain: string, userName: string) => `t3code-${domain}-${userName}`;

export const serviceLauncherLockPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_LAUNCHER_LOCK_FILE);

// An exclusive SQLite transaction, like the server's owner lock: the OS drops it when the holder dies.
async function tryAcquireSqliteLock(
  lockPath: string,
  busyTimeoutMs = 0,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(lockPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN EXCLUSIVE;`);
    return db;
  } catch (cause) {
    db.close();
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return undefined;
    throw cause;
  }
}

export async function serviceLauncherIsRunning(lockPath: string): Promise<boolean> {
  if (!NodeFS.existsSync(lockPath)) return false;
  const lock = await tryAcquireSqliteLock(lockPath);
  lock?.close();
  return lock === undefined;
}

const servingLockPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_SERVING_LOCK_FILE);

/** Whether a launcher has, or is about to start, a server for this home. An idle one does not. */
export const serviceLauncherIsServing = (baseDir: string): Promise<boolean> =>
  serviceLauncherIsRunning(servingLockPath(baseDir)).catch(() => false);

/** Resolves once no launcher holds the lock; the caller bounds the wait through `signal`. */
export async function waitForServiceLauncherExit(
  lockPath: string,
  signal: AbortSignal,
): Promise<void> {
  while (await serviceLauncherIsRunning(lockPath)) {
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Mirror acquireServerOwnership: the lock, then a live pre-lock server-runtime.json owner;
// leave other failures for server startup to report.
export async function stateDirOwned(baseDir: string): Promise<boolean> {
  const stateDir = NodePath.join(baseDir, "userdata");
  const lock = await tryAcquireSqliteLock(NodePath.join(stateDir, "server-owner.sqlite")).catch(
    () => null,
  );
  if (lock === null) return false;
  if (lock === undefined) return true;
  lock.close();
  let record: unknown;
  try {
    record = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stateDir, "server-runtime.json"), "utf8"),
    );
  } catch {
    return false;
  }
  if (typeof record !== "object" || record === null || "ownerId" in record) return false;
  const pid = "pid" in record ? record.pid : undefined;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EPERM")) return false;
  }
  const recordedAt = Date.parse(
    "startedAt" in record && typeof record.startedAt === "string" ? record.startedAt : "",
  );
  if (!Number.isFinite(recordedAt)) return true;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  const { command, args, env } = legacyOwnerStartTimeCommand(pid, platform, process.env);
  const output = await new Promise<string | undefined>((resolve) =>
    NodeChildProcess.execFile(
      command,
      args,
      { env: { ...process.env, ...env }, timeout: 2_000, maxBuffer: 16_384 },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    ),
  );
  return legacyOwnerStartedBeforeRecord(output, recordedAt, platform);
}

const stopMarkerPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_STOP_MARKER_FILE);
const restartPendingPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_RESTART_PENDING_FILE);

const databaseOwnershipConflict = new Error("Another server owns the database.");

export class Launcher {
  readonly #baseDir: string;
  readonly #statePath: string;
  #state: ServiceState;
  #child: ManagedChild | null = null;
  #timer: NodeJS.Timeout | undefined;
  #transitions: Promise<void> = Promise.resolve();
  #stopRequested = false;
  readonly #stopSignal = new AbortController();
  #stopping = false;
  #done = false;
  readonly #completion = Promise.withResolvers<void>();
  readonly #backupSpaceProbe: Partial<BackupSpaceProbe> | undefined;
  readonly #serviceUnit: ServiceUnit | undefined;
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #stateDirOwnerPollMs: number;
  #stateDirFreeProbes = 0;
  readonly #output: number | undefined;
  readonly #lockPath: string | undefined;
  #servingLock: { readonly close: () => void } | undefined;
  readonly #stopChildOverIpc: boolean;
  readonly #probationTiming: typeof DEFAULT_PROBATION_TIMING;
  readonly #clock: ProbationClock;
  readonly #spawn: typeof NodeChildProcess.spawn;
  readonly #launcherVersion: string | undefined;
  readonly #handoffDelayMs: number;

  constructor(
    baseDir: string,
    state: ServiceState,
    options: {
      readonly backupSpaceProbe?: Partial<BackupSpaceProbe>;
      readonly serviceUnit?: ServiceUnit;
      readonly environment?: Readonly<NodeJS.ProcessEnv>;
      readonly stateDirOwnerPollMs?: number;
      /** Launcher and server output, for managers that cannot redirect it. */
      readonly output?: number;
      /** Makes this the only launcher for its home; a replacement waits for the one stopping. */
      readonly lockPath?: string;
      /** Windows `kill()` is TerminateProcess, which skips the server's shutdown finalizers. */
      readonly stopChildOverIpc?: boolean;
      readonly probationTiming?: Partial<typeof DEFAULT_PROBATION_TIMING>;
      readonly clock?: ProbationClock;
      readonly spawn?: typeof NodeChildProcess.spawn;
      readonly launcherVersion?: string;
      readonly handoffDelayMs?: number;
    } = {},
  ) {
    this.#baseDir = baseDir;
    this.#probationTiming = { ...DEFAULT_PROBATION_TIMING, ...options.probationTiming };
    this.#clock = options.clock ?? { now: Date.now, setTimeout, clearTimeout };
    this.#spawn = options.spawn ?? NodeChildProcess.spawn;
    this.#launcherVersion = options.launcherVersion;
    this.#handoffDelayMs = options.handoffDelayMs ?? HANDOFF_DELAY_MS;
    this.#stateDirOwnerPollMs = options.stateDirOwnerPollMs ?? STATE_DIR_OWNER_POLL_MS;
    this.#backupSpaceProbe = options.backupSpaceProbe;
    this.#serviceUnit = options.serviceUnit;
    this.#environment = { ...(options.environment ?? process.env) };
    this.#output = options.output;
    this.#lockPath = options.lockPath;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
    this.#stopChildOverIpc = options.stopChildOverIpc ?? process.platform === "win32";
    this.#statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    this.#state = state;
  }

  async run(): Promise<void> {
    const onSigterm = () => void this.stop("SIGTERM");
    const onSigint = () => void this.stop("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    try {
      const lock =
        this.#lockPath === undefined ? undefined : await this.#acquireLock(this.#lockPath);
      try {
        // The launcher that held the lock may have moved the state since main read it.
        if (lock !== undefined) this.#state = await readServiceState(this.#statePath);
        // A stop that arrived before this point leaves nothing to start or recover.
        if (!this.#stopRequested) this.#enqueue(() => this.#recover());
        await this.#completion.promise;
      } finally {
        if (lock !== undefined) {
          // Releasing the lock says this launcher is done with the home.
          await this.#transitions.catch(() => undefined);
          lock.close();
        }
      }
    } finally {
      this.#releaseServing();
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    }
  }

  async #acquireLock(lockPath: string): Promise<{ readonly close: () => void } | undefined> {
    for (let attempt = 1; !this.#stopRequested; attempt++) {
      const lock = await tryAcquireSqliteLock(lockPath);
      if (lock !== undefined) return lock;
      if (attempt >= LOCK_ATTEMPTS) {
        throw new Error("Another zxcz Code service launcher still runs for this zxcz Code home.");
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
    return undefined;
  }

  // Advisory: without it an SSH launch may start its own server, as it does beside no service.
  async #claimServing(): Promise<void> {
    // An SSH launch probes this lock for a moment; wait out that probe.
    this.#servingLock ??= await tryAcquireSqliteLock(servingLockPath(this.#baseDir), 250).catch(
      () => undefined,
    );
  }

  #releaseServing(): void {
    this.#servingLock?.close();
    this.#servingLock = undefined;
  }

  #terminate(child: NodeChildProcess.ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
    return terminateChild(child, signal, this.#stopChildOverIpc);
  }

  // Diagnostics are best-effort: a full log filesystem must not stop the launcher waiting for space.
  #log(line: string): void {
    try {
      if (this.#output === undefined) process.stderr.write(line);
      else NodeFS.writeSync(this.#output, line);
    } catch {}
  }

  #enqueue(transition: () => Promise<void>): void {
    this.#transitions = this.#transitions
      .then(transition, transition)
      .catch((cause: unknown) =>
        this.#fatal(cause instanceof Error ? cause : new Error(String(cause))),
      );
  }

  async #fatal(error: Error): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    this.#stopping = true;
    this.#clearTimer();
    const child = this.#child?.process;
    this.#child = null;
    if (child !== undefined) await this.#terminate(child);
    this.#completion.reject(error);
  }

  async stop(signal: NodeJS.Signals): Promise<void> {
    // Write synchronously on signal receipt; a terminating child needs the marker in its finalizer.
    try {
      NodeFS.writeFileSync(stopMarkerPath(this.#baseDir), "", { mode: 0o600 });
    } catch {}
    if (this.#stopRequested || this.#stopping) {
      await this.#completion.promise.catch(() => undefined);
      return;
    }
    this.#stopRequested = true;
    this.#stopSignal.abort();
    this.#clearTimer();
    this.#enqueue(async () => {
      // Let in-progress updates start replacements first; replacements observe the marker and own pre-activation tunnel cleanup.
      this.#stopping = true;
      // An exit-78 transition queued before this one may have started the owner poll.
      this.#clearTimer();
      const child = this.#child?.process;
      this.#child = null;
      if (child !== undefined) await this.#terminate(child, signal);
      const probation = this.#state.probation;
      if (
        probation !== undefined &&
        probation.rollbackIntent !== true &&
        probation.ownershipHold !== true &&
        probation.stoppedAt === undefined
      ) {
        await this.#selectState({
          ...this.#state,
          probation: { ...probation, generationOpen: false, stoppedAt: this.#clock.now() },
        });
      }
      this.#done = true;
      this.#completion.resolve();
    });
    await this.#completion.promise.catch(() => undefined);
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) this.#clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #serviceStartDiskSpaceBlocker(): Promise<string | undefined> {
    const databasePath =
      this.#state.update?.status === "pending"
        ? this.#state.update.dbPath
        : NodePath.join(this.#baseDir, "userdata", "statev2.sqlite");
    const resolvedDatabasePath = await resolveSqlitePath(databasePath).catch(() => databasePath);
    const freeBytes = async (directory: string): Promise<number> => {
      try {
        return await filesystemBackupSpaceProbe.readFreeBytes(directory);
      } catch (cause) {
        const parent = NodePath.dirname(directory);
        if ((cause as NodeJS.ErrnoException).code === "ENOENT" && parent !== directory) {
          return freeBytes(parent);
        }
        return Number.POSITIVE_INFINITY;
      }
    };
    const available = await Promise.all([
      freeBytes(this.#baseDir),
      freeBytes(NodePath.dirname(resolvedDatabasePath)),
    ]);
    const free = Math.min(...available);
    return free < MIN_SERVICE_START_FREE_BYTES
      ? `zxcz Code needs at least ${MIN_SERVICE_START_FREE_BYTES} bytes free before starting the server; ${free} bytes available.`
      : undefined;
  }

  async #deferForDiskSpace(retry: () => Promise<void>): Promise<boolean> {
    const reason = await this.#serviceStartDiskSpaceBlocker();
    if (reason === undefined) return false;
    // A stop during the probe must not arm a retry that outlives it.
    if (this.#stopRequested) return true;
    this.#clearTimer();
    this.#releaseServing();
    this.#log(`[service-launcher] ${reason} Waiting for free space before retrying.\n`);
    this.#timer = setInterval(
      () =>
        this.#enqueue(async () => {
          if (this.#child !== null || this.#stopping) return;
          if ((await this.#serviceStartDiskSpaceBlocker()) !== undefined) return;
          this.#clearTimer();
          await this.#claimServing();
          await retry();
        }),
      DISK_SPACE_RETRY_MS,
    );
    return true;
  }

  async #selectState(next: ServiceState, requestedVersion?: string): Promise<void> {
    await this.#withSelection(async (selected) => {
      if (
        requestedVersion !== undefined &&
        !(await runtimeExists(this.#baseDir, requestedVersion))
      ) {
        throw new Error("The requested target runtime is missing or incomplete.");
      }
      if (requestedVersion !== undefined && selected.quarantine?.[requestedVersion] !== undefined) {
        throw new Error(
          `t3@${requestedVersion} is quarantined. Use t3 update --clear-quarantine to retry it.`,
        );
      }
      await this.#writeSelection(
        next.quarantine === this.#state.quarantine
          ? {
              ...next,
              ...(selected.quarantine === undefined ? {} : { quarantine: selected.quarantine }),
            }
          : next,
      );
    });
  }

  async #writeSelection(next: ServiceState): Promise<void> {
    await writeServiceState(this.#statePath, next);
    this.#state = next;
  }

  async #withSelection(operation: (selected: ServiceState) => Promise<void>): Promise<void> {
    const release = await acquireServiceSelectionLock(this.#statePath);
    try {
      const selected = await requireServiceState(this.#statePath, true);
      // Local installs replace the selection and clear its update record. An old
      // launcher must not restore its own selection when asked to update again.
      if (
        selected.activeVersion !== this.#state.activeVersion ||
        selected.update?.id !== this.#state.update?.id ||
        JSON.stringify(selected.update) !== JSON.stringify(this.#state.update) ||
        JSON.stringify(selected.probation) !== JSON.stringify(this.#state.probation)
      ) {
        throw new Error("Service selection changed. Restart the service before updating.");
      }
      await operation(selected);
    } finally {
      release();
    }
  }

  async #recover(): Promise<void> {
    await this.#claimServing();
    // Clear old stop markers to preserve future tunnels; clear restart-pending only for the awaited version to avoid CLI races.
    await NodeFSP.rm(stopMarkerPath(this.#baseDir), { force: true }).catch(() => undefined);
    const restartPending = restartPendingPath(this.#baseDir);
    try {
      const release = await acquireServiceSelectionLock(this.#statePath);
      try {
        const selected = await requireServiceState(this.#statePath, true);
        const awaitedVersion = await NodeFSP.readFile(restartPending, "utf8").catch(
          () => undefined,
        );
        const awaited = awaitedVersion?.trim();
        if (
          selected.activeVersion === this.#state.activeVersion &&
          selected.update?.id === this.#state.update?.id &&
          selected.update?.status === this.#state.update?.status &&
          awaited !== undefined &&
          isExactServiceVersion(awaited) &&
          compareExactServiceVersions(awaited, this.#state.activeVersion) <= 0
        ) {
          await NodeFSP.rm(restartPending, { force: true });
        }
      } finally {
        release();
      }
    } catch (error) {
      process.stderr.write(
        `[service-launcher] Could not clear ${restartPending}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    const update = this.#state.update;
    const probation = this.#state.probation;
    if (probation !== undefined && update?.status === "pending") {
      if (probation.ownershipHold === true) {
        this.#holdProbation("Another server acquired database ownership during probation.");
      } else if (await this.#databaseOwnedAfterLauncherRestart(probation.childPid)) {
        if (this.#stopRequested) return;
        await this.#selectState({
          ...this.#state,
          probation: { ...probation, generationOpen: false, ownershipHold: true },
        });
        this.#holdProbation("Another server still owns the database during probation recovery.");
      } else if (
        probation.rollbackIntent === true ||
        (await databaseRestorePending(this.#baseDir, update))
      ) {
        if (probation.rollbackIntent !== true) {
          this.#holdProbation("The SQLite restore marker has no matching rollback intent.");
        } else {
          await this.#restoreProbation(update, probation);
        }
      } else if (probation.generationOpen) {
        await this.#failGeneration("launcher-interrupted");
      } else {
        const { stoppedAt, ...previous } = probation;
        if (stoppedAt !== undefined) {
          const now = this.#clock.now();
          const { continuousHealthyMs, probeIntervalMs, probeTimeoutMs } = this.#probationTiming;
          const remaining = Math.max(
            probation.deadlineAt - stoppedAt,
            continuousHealthyMs + probeIntervalMs + probeTimeoutMs,
          );
          await this.#selectState({
            ...this.#state,
            probation: { ...previous, deadlineAt: now + remaining },
          });
        }
        await this.#restartProbation();
      }
      return;
    }
    if (update?.status !== "pending") {
      if (update !== undefined) {
        await discardDatabaseBackup(this.#baseDir, update.id).catch(() => undefined);
      }
      try {
        await this.#startChild(this.#state.activeVersion, "active", update);
      } finally {
        if (update !== undefined) await this.#repointServiceUnit(this.#state.activeVersion);
      }
      return;
    }
    if (update.ownershipHold === true) {
      this.#holdProbation("Another server acquired database ownership during the update.");
      return;
    }
    if (
      update.rollbackReason !== undefined ||
      (await databaseRestorePending(this.#baseDir, update))
    ) {
      await this.#returnToPrevious(
        update,
        "rolled-back",
        update.rollbackReason ?? "rollback-interrupted",
      );
      return;
    }
    if (!(await runtimeExists(this.#baseDir, update.targetVersion))) {
      await this.#returnToPrevious(update, "failed", "target-runtime-missing");
      return;
    }
    await this.#startTrial(update);
  }

  async #databaseOwnedAfterLauncherRestart(childPid: number | undefined): Promise<boolean> {
    if (!(await stateDirOwned(this.#baseDir))) return false;
    if (childPid === undefined) return true;
    try {
      process.kill(childPid, 0);
    } catch {
      return true;
    }
    // The previous launcher may have just closed IPC, leaving its child a short shutdown grace.
    for (let elapsed = 0; elapsed < TERMINATE_GRACE_MS && !this.#stopRequested; elapsed += 250) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (!(await stateDirOwned(this.#baseDir))) return false;
    }
    return true;
  }

  async #startTrial(pending: PendingServiceUpdate): Promise<void> {
    if (await this.#deferForDiskSpace(() => this.#startTrial(pending))) return;
    try {
      if (pending.capability === PROBATION_CAPABILITY) {
        await this.#withSelection(() =>
          this.#withDatabaseOwnership(async () => {
            if (pending.trialStarted !== true) {
              await backupDatabaseOnce(this.#baseDir, pending, this.#stopSignal.signal);
            }
            await verifyDatabaseBackup(this.#baseDir, pending);
            if (pending.trialStarted !== true) {
              await this.#writeSelection({
                ...this.#state,
                update: { ...pending, trialStarted: true },
              });
            }
          }),
        );
      } else {
        await backupDatabaseOnce(this.#baseDir, pending, this.#stopSignal.signal);
      }
    } catch (cause) {
      // A stop aborts the copy and leaves the update pending for the next start.
      if (this.#stopRequested) return;
      this.#log(
        `[service-launcher] Backing up the database before the update failed: ${cause instanceof Error ? cause.message : String(cause)}\n`,
      );
      if (
        pending.capability === PROBATION_CAPABILITY &&
        (pending.trialStarted === true || cause === databaseOwnershipConflict)
      ) {
        if (cause === databaseOwnershipConflict) {
          await this.#selectState({ ...this.#state, update: { ...pending, ownershipHold: true } });
        }
        this.#holdProbation(cause instanceof Error ? cause.message : String(cause));
      } else {
        await this.#returnToPrevious(pending, "failed", "db-backup-failed");
      }
      return;
    }
    if (this.#stopRequested) return;
    const current = this.#state.update;
    if (current?.status !== "pending") return;
    try {
      await this.#startChild(current.targetVersion, "trial", current);
    } catch {
      await this.#returnToPrevious(current, "failed", "candidate-start-failed");
    }
  }

  async #startChild(version: string, role: ChildRole, update?: ServiceUpdateRecord): Promise<void> {
    if (this.#stopping || (this.#stopRequested && role === "probation")) return;
    if (
      role !== "probation" &&
      (await this.#deferForDiskSpace(() =>
        role === "trial" && update?.status === "pending"
          ? this.#startTrial(update)
          : this.#startChild(version, role, update),
      ))
    )
      return;
    if (!(await runtimeExists(this.#baseDir, version))) {
      throw new Error(`Selected t3@${version} runtime is missing or incomplete.`);
    }
    if (this.#stopping) return;
    const paths = runtimePaths(this.#baseDir, version);
    const probation = role === "probation" ? this.#state.probation : undefined;
    const generation =
      probation?.generation ??
      (role === "trial" &&
      update?.status === "pending" &&
      update.capability === PROBATION_CAPABILITY
        ? 1
        : undefined);
    const context: ServiceLauncherContext = {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      capability: PROBATION_CAPABILITY,
      childVersion: version,
      ...(update === undefined ? {} : { update }),
      ...(generation === undefined ? {} : { generation }),
      ...(probation === undefined ? {} : { deadlineAt: probation.deadlineAt }),
      ...(update?.status === "committed" && this.#state.reconcileLaunchers === true
        ? { reconcileLaunchers: true as const }
        : {}),
    };
    const spawnArguments = runtimeSpawnArguments(paths);
    const appendStdout = this.#output === undefined && isRegularFile(1);
    const appendStderr = this.#output === undefined && isRegularFile(2);
    const child = this.#spawn(spawnArguments.command, spawnArguments.args, {
      env: { ...this.#environment, [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) },
      stdio:
        this.#output === undefined
          ? ["inherit", appendStdout ? "pipe" : "inherit", appendStderr ? "pipe" : "inherit", "ipc"]
          : ["ignore", this.#output, this.#output, "ipc"],
    });
    if (child.stdout !== null) appendOutput(child.stdout, 1);
    if (child.stderr !== null) appendOutput(child.stderr, 2);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      child.once("error", onError);
      child.once("spawn", () => {
        child.removeListener("error", onError);
        child.on("error", (error) =>
          this.#log(`[service-launcher] Child process error: ${error.message}\n`),
        );
        resolve();
      });
    });
    if (this.#stopping) {
      await this.#terminate(child);
      return;
    }

    const managed: ManagedChild = {
      version,
      role,
      process: child,
      ...(generation === undefined ? {} : { generation }),
      health: createProbationHealth(),
    };
    this.#child = managed;
    child.on("message", (value) => {
      const message = decodeServiceLauncherChildMessage(value);
      if (message !== undefined) this.#enqueue(() => this.#handleMessage(managed, message));
    });
    child.once("exit", (code, signal) =>
      this.#enqueue(() => this.#handleExit(managed, code, signal)),
    );

    if (probation !== undefined && child.pid !== undefined) {
      try {
        await this.#selectState({
          ...this.#state,
          probation: { ...probation, childPid: child.pid },
        });
      } catch (cause) {
        this.#child = null;
        await this.#terminate(child);
        throw cause;
      }
    }
    if (role === "trial" || role === "probation") {
      this.#timer = this.#clock.setTimeout(
        () => this.#enqueue(() => this.#handlePreparedTimeout(managed)),
        probation === undefined
          ? PREPARED_TIMEOUT_MS
          : Math.max(0, probation.deadlineAt - this.#clock.now()),
      );
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      this.#enqueue(() => this.#handleExit(managed, child.exitCode, child.signalCode));
    }
  }

  async #handleMessage(child: ManagedChild, message: ServiceLauncherChildMessage): Promise<void> {
    if (this.#child !== child || this.#stopRequested || this.#stopping) return;
    if (message.type === "request-update") {
      await this.#handleUpdateRequest(child, message);
      return;
    }
    const pending = this.#state.update;
    if (message.type === "launchers-reconciled") {
      if (
        child.role === "active" &&
        pending?.status === "committed" &&
        pending.id === message.updateId &&
        this.#state.reconcileLaunchers === true
      ) {
        const { reconcileLaunchers: _, ...state } = this.#state;
        await this.#selectState(state);
      }
      return;
    }
    if (message.type === "prepared") {
      await this.#handlePrepared(child, message);
    } else if (
      pending?.status === "pending" &&
      message.updateId === pending.id &&
      message.generation === child.generation
    ) {
      if (message.type === "health-result")
        await this.#handleHealth(child, message.probeId, message.healthy);
      else if (child.role === "probation") await this.#failGeneration("readiness", child, true);
      else if (child.role === "trial")
        await this.#returnToPrevious(pending, "rolled-back", "readiness", child);
    }
  }

  async #handleUpdateRequest(
    child: ManagedChild,
    message: Extract<ServiceLauncherChildMessage, { readonly type: "request-update" }>,
  ): Promise<void> {
    const reject = (reason: string) =>
      sendMessage(child.process, { type: "update-rejected", reason });
    if (child.role !== "active") {
      await reject("Only the active server can request an update.");
      return;
    }
    if (child.version !== this.#state.activeVersion) {
      await reject("The requesting server is not the selected active version.");
      return;
    }
    if (this.#state.update?.status === "pending") {
      await reject("Another server update is already pending.");
      return;
    }
    if (!isExactServiceVersion(message.targetVersion)) {
      await reject("The requested target is not an exact version.");
      return;
    }
    if (compareExactServiceVersions(message.targetVersion, child.version) <= 0) {
      await reject("Remote updates must select a newer server version.");
      return;
    }
    if (!NodePath.isAbsolute(message.dbPath)) {
      await reject("The requested database path is not absolute.");
      return;
    }
    if (!(await runtimeExists(this.#baseDir, message.targetVersion))) {
      await reject("The requested target runtime is missing or incomplete.");
      return;
    }
    // Failed checks must refuse updates rather than stop the server with unknown backup capacity.
    const backupBlocker = await databaseBackupBlocker(
      this.#baseDir,
      message.dbPath,
      this.#backupSpaceProbe,
      message.capability === PROBATION_CAPABILITY,
    ).catch(
      (error: unknown) =>
        `Could not check that the database backup fits before updating: ${error instanceof Error ? error.message : String(error)}. The server was not stopped.`,
    );
    if (!child.process.connected) return;
    if (backupBlocker !== undefined) {
      await reject(backupBlocker);
      return;
    }

    if (message.automatic === true && message.capability !== PROBATION_CAPABILITY) {
      await reject("Automatic updates require probation support.");
      return;
    }
    const pending: PendingServiceUpdate = {
      id: NodeCrypto.randomUUID(),
      fromVersion: child.version,
      targetVersion: message.targetVersion,
      dbPath: message.dbPath,
      status: "pending",
      ...(message.capability === undefined ? {} : { capability: message.capability }),
      ...(message.automatic === undefined ? {} : { automatic: message.automatic }),
    };
    const { reconcileLaunchers: _, ...previous } = this.#state;
    const next: ServiceState = {
      ...previous,
      update: pending,
      ...(pending.capability === undefined
        ? {}
        : {
            launcherVersion: this.#state.launcherVersion ?? this.#launcherVersion ?? child.version,
            quarantine: this.#state.quarantine ?? {},
          }),
    };
    try {
      await this.#selectState(next, message.targetVersion);
    } catch (error) {
      await reject(error instanceof Error ? error.message : String(error));
      return;
    }
    await sendMessage(child.process, { type: "update-accepted", updateId: pending.id }).catch(
      (cause: unknown) => {
        this.#log(
          `[service-launcher] Could not acknowledge the durable update request: ${String(cause)}\n`,
        );
      },
    );
    this.#timer = this.#clock.setTimeout(
      () => this.#enqueue(() => this.#beginTrial(child)),
      this.#handoffDelayMs,
    );
  }

  async #beginTrial(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "active" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    // Anything thrown outside its own fallback still leaves the offline backup to run.
    const finishOnlineBackup =
      pending.capability === PROBATION_CAPABILITY
        ? undefined
        : await startOnlineDatabaseBackup(this.#baseDir, pending, this.#backupSpaceProbe).catch(
            () => undefined,
          );
    this.#child = null;
    await this.#terminate(child.process);
    await finishOnlineBackup?.();
    await this.#startTrial(pending);
  }

  async #handlePrepared(
    child: ManagedChild,
    { updateId, generation }: Extract<ServiceLauncherChildMessage, { type: "prepared" }>,
  ): Promise<void> {
    const pending = this.#state.update;
    if (
      pending?.status === "pending" &&
      pending.id === updateId &&
      child.generation !== undefined &&
      generation === child.generation
    ) {
      if (child.role === "trial") await this.#selectProbation(child, pending);
      else if (child.role === "probation" && child.health.nextProbeId === 1) {
        await this.#beginProbing(child);
      }
      return;
    }
    if (child.role === "probation" || generation !== undefined) return;
    if (pending?.status === "pending" && pending.capability === PROBATION_CAPABILITY) {
      await this.#returnToPrevious(pending, "rolled-back", "probation-unsupported", child);
      return;
    }
    if (
      child.role !== "trial" ||
      pending?.status !== "pending" ||
      pending.id !== updateId ||
      pending.targetVersion !== child.version
    ) {
      if (child.role === "trial" && pending?.status === "pending") {
        await this.#returnToPrevious(pending, "rolled-back", "invalid-prepared", child);
        return;
      }
      throw new Error("Trial child reported prepared for an unexpected update.");
    }
    this.#clearTimer();
    const committed = terminalUpdate({ pending, status: "committed" });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.targetVersion,
      update: committed,
    };
    await this.#selectState(next);
    child.role = "active";
    // The commit is already durable, so answer before the cleanup: the trial waits only
    // 30 seconds for this reply, and dropping the backup can take longer than that.
    try {
      await sendMessage(child.process, { type: "committed", updateId: committed.id });
    } finally {
      await discardDatabaseBackup(this.#baseDir, committed.id).catch(() => undefined);
      await this.#repointServiceUnit(committed.targetVersion);
    }
  }

  async #selectProbation(child: ManagedChild, pending: PendingServiceUpdate): Promise<void> {
    if (child.generation === undefined) return;
    const selectedAt = this.#clock.now();
    const probation: ServiceProbation = {
      updateId: pending.id,
      fromVersion: pending.fromVersion,
      targetVersion: pending.targetVersion,
      dbPath: pending.dbPath,
      selectedAt,
      deadlineAt: selectedAt + this.#probationTiming.windowMs,
      failureCount: 0,
      generation: child.generation,
      generationOpen: true,
      ...(child.process.pid === undefined ? {} : { childPid: child.process.pid }),
    };
    await this.#selectState({ ...this.#state, activeVersion: pending.targetVersion, probation });
    child.role = "probation";
    await this.#beginProbing(child);
  }

  async #beginProbing(child: ManagedChild): Promise<void> {
    const probation = this.#state.probation;
    if (probation === undefined || child.generation !== probation.generation) return;
    void sendMessage(child.process, {
      type: "selected",
      updateId: probation.updateId,
      generation: probation.generation,
      deadlineAt: probation.deadlineAt,
    }).catch(() => undefined);
    await this.#sendProbe(child);
  }

  async #sendProbe(child: ManagedChild): Promise<void> {
    const probation = this.#state.probation;
    if (
      this.#child !== child ||
      this.#stopRequested ||
      probation === undefined ||
      child.generation !== probation.generation ||
      child.role !== "probation"
    )
      return;
    const { health } = child;
    const now = this.#clock.now();
    if (now >= probation.deadlineAt) {
      const { continuousHealthyMs, probeIntervalMs, probeTimeoutMs } = this.#probationTiming;
      if (
        child.process.exitCode === null &&
        child.process.signalCode === null &&
        health.healthySince !== undefined &&
        health.lastHealthyAt !== undefined &&
        now - health.healthySince >= continuousHealthyMs &&
        now - health.lastHealthyAt <= probeIntervalMs + probeTimeoutMs
      ) {
        await this.#stabilize(child, probation);
      } else {
        await this.#failGeneration("deadline", child, true);
      }
      return;
    }
    this.#clearTimer();
    const remaining = probation.deadlineAt - now;
    if (remaining < this.#probationTiming.probeTimeoutMs) {
      this.#timer = this.#clock.setTimeout(
        () => this.#enqueue(() => this.#sendProbe(child)),
        remaining,
      );
      return;
    }
    const probeId = health.nextProbeId++;
    health.outstanding = probeId;
    this.#timer = this.#clock.setTimeout(
      () => this.#enqueue(() => this.#handleHealth(child, probeId, false)),
      this.#probationTiming.probeTimeoutMs,
    );
    // IPC backpressure cannot delay the watchdog deadline.
    void sendMessage(child.process, {
      type: "health-probe",
      updateId: probation.updateId,
      generation: probation.generation,
      probeId,
    }).catch(() => this.#enqueue(() => this.#handleHealth(child, probeId, false)));
  }

  async #handleHealth(child: ManagedChild, probeId: number, healthy: boolean): Promise<void> {
    const probation = this.#state.probation;
    const { health } = child;
    if (
      this.#child !== child ||
      child.role !== "probation" ||
      this.#stopRequested ||
      probation === undefined ||
      health.outstanding !== probeId
    )
      return;
    health.outstanding = undefined;
    this.#clearTimer();
    const now = this.#clock.now();
    if (healthy) {
      health.healthySince ??= now;
      health.lastHealthyAt = now;
      health.consecutiveFailures = 0;
      if (now - health.healthySince >= this.#probationTiming.continuousHealthyMs) {
        await this.#stabilize(child, probation);
        return;
      }
    } else {
      health.healthySince = undefined;
      health.consecutiveFailures += 1;
      if (health.consecutiveFailures >= 2) {
        await this.#failGeneration("probe-failed", child);
        return;
      }
    }
    this.#timer = this.#clock.setTimeout(
      () => this.#enqueue(() => this.#sendProbe(child)),
      Math.max(0, Math.min(this.#probationTiming.probeIntervalMs, probation.deadlineAt - now)),
    );
  }

  async #stabilize(child: ManagedChild, probation: ServiceProbation): Promise<void> {
    const pending = this.#state.update;
    if (pending?.status !== "pending") return;
    this.#clearTimer();
    const { probation: _, ...state } = this.#state;
    const committed = terminalUpdate({ pending, status: "committed" });
    let selected = false;
    await this.#withSelection(async (current) => {
      if (
        this.#stopRequested ||
        child.process.exitCode !== null ||
        child.process.signalCode !== null
      )
        return;
      await this.#writeSelection({
        ...state,
        update: committed,
        reconcileLaunchers: true,
        ...(current.quarantine === undefined ? {} : { quarantine: current.quarantine }),
      });
      selected = true;
    });
    if (!selected) return;
    child.role = "active";
    try {
      await sendMessage(child.process, {
        type: "stabilized",
        updateId: probation.updateId,
        generation: probation.generation,
      });
    } catch (cause) {
      this.#log(`[service-launcher] Could not release the stabilized child: ${String(cause)}\n`);
      this.#child = null;
      await this.#terminate(child.process);
      if (!this.#stopRequested) await this.#startChild(pending.targetVersion, "active", committed);
    } finally {
      await this.#repointServiceUnit(pending.targetVersion);
      await discardDatabaseBackup(this.#baseDir, pending.id).catch(() => undefined);
    }
  }

  #quarantine(state: ServiceState, pending: PendingServiceUpdate, reason: ProbationFailureReason) {
    const previous = state.quarantine?.[pending.targetVersion];
    const now = Math.max(this.#clock.now(), previous?.lastFailedAt ?? 0);
    return {
      ...state.quarantine,
      [pending.targetVersion]: {
        firstFailedAt: previous?.firstFailedAt ?? now,
        lastFailedAt: now,
        updateId: pending.id,
        reason,
      },
    };
  }

  async #failGeneration(
    reason: ProbationFailureReason,
    child?: ManagedChild,
    immediately = false,
  ): Promise<void> {
    const pending = this.#state.update;
    const probation = this.#state.probation;
    if (
      this.#stopRequested ||
      pending?.status !== "pending" ||
      probation === undefined ||
      probation.rollbackIntent === true ||
      (child !== undefined && this.#child !== child)
    )
      return;
    this.#clearTimer();
    const failureCount =
      probation.failureCount + (probation.generationOpen && reason !== "deadline" ? 1 : 0);
    const rollbackReason =
      immediately || failureCount >= 3
        ? reason
        : this.#clock.now() >= probation.deadlineAt
          ? "deadline"
          : undefined;
    const next: ServiceProbation = { ...probation, failureCount, generationOpen: false };
    if (rollbackReason !== undefined) {
      const rollback = { ...next, rollbackIntent: true as const, rollbackReason };
      await this.#withSelection((selected) =>
        this.#writeSelection({
          ...this.#state,
          probation: rollback,
          quarantine: this.#quarantine(selected, pending, rollbackReason),
        }),
      );
      await this.#restoreProbation(pending, rollback);
      return;
    }
    await this.#selectState({ ...this.#state, probation: next });
    if (child !== undefined) {
      this.#child = null;
      await this.#terminate(child.process);
    }
    const backoff = this.#probationTiming.retryDelayMs[failureCount === 1 ? 0 : 1];
    this.#timer = this.#clock.setTimeout(
      () => this.#enqueue(() => this.#restartProbation()),
      Math.max(0, Math.min(backoff, probation.deadlineAt - this.#clock.now())),
    );
  }

  async #restartProbation(): Promise<void> {
    this.#clearTimer();
    const pending = this.#state.update;
    const probation = this.#state.probation;
    if (this.#stopRequested || pending?.status !== "pending" || probation === undefined) return;
    if (this.#clock.now() >= probation.deadlineAt) {
      await this.#failGeneration("deadline", undefined, true);
      return;
    }
    if (await stateDirOwned(this.#baseDir)) {
      await this.#selectState({ ...this.#state, probation: { ...probation, ownershipHold: true } });
      this.#holdProbation("Another server acquired database ownership during probation.");
      return;
    }
    const { childPid: _, ...previous } = probation;
    await this.#selectState({
      ...this.#state,
      probation: { ...previous, generation: probation.generation + 1, generationOpen: true },
    });
    try {
      await this.#startChild(pending.targetVersion, "probation", pending);
    } catch {
      await this.#failGeneration("candidate-start-failed");
    }
  }

  #holdProbation(reason: string): void {
    this.#clearTimer();
    this.#log(
      `[service-launcher] Probation held: ${reason} The previous runtime has not been started.\n`,
    );
    const stayAlive = () => {
      this.#timer = this.#clock.setTimeout(stayAlive, 60_000);
    };
    stayAlive();
  }

  async #withDatabaseOwnership(operation: () => Promise<void>): Promise<void> {
    if (await stateDirOwned(this.#baseDir)) throw databaseOwnershipConflict;
    const stateDir = NodePath.join(this.#baseDir, "userdata");
    await NodeFSP.mkdir(stateDir, { recursive: true, mode: 0o700 });
    const ownership = await tryAcquireSqliteLock(NodePath.join(stateDir, "server-owner.sqlite"));
    if (ownership === undefined) throw databaseOwnershipConflict;
    try {
      await operation();
    } finally {
      ownership.close();
    }
  }

  async #restoreProbation(
    pending: PendingServiceUpdate,
    probation: ServiceProbation,
  ): Promise<void> {
    this.#clearTimer();
    const child = this.#child;
    this.#child = null;
    if (child !== null) await this.#terminate(child.process);
    if (this.#stopRequested) return;
    const { probation: _, ...state } = this.#state;
    const outcome = terminalUpdate({
      pending,
      status: "rolled-back",
      reason: probation.rollbackReason ?? "deadline",
    });
    try {
      await this.#withSelection((selected) =>
        this.#withDatabaseOwnership(async () => {
          await restoreDatabaseBackup(this.#baseDir, pending, this.#backupSpaceProbe);
          await this.#writeSelection({
            ...state,
            activeVersion: pending.fromVersion,
            update: outcome,
            ...(selected.quarantine === undefined ? {} : { quarantine: selected.quarantine }),
          });
        }),
      );
    } catch (cause) {
      if (cause === databaseOwnershipConflict) {
        await this.#selectState({
          ...this.#state,
          probation: { ...probation, ownershipHold: true },
        });
      }
      this.#holdProbation(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    await this.#repointServiceUnit(pending.fromVersion);
    await discardDatabaseBackup(this.#baseDir, pending.id).catch(() => undefined);
    if (!this.#stopRequested) await this.#startChild(pending.fromVersion, "active", outcome);
  }

  // Selection is durable before this best-effort unit reconciliation.
  async #repointServiceUnit(version: string): Promise<void> {
    const unit = this.#serviceUnit;
    if (unit === undefined) return;
    try {
      const release = await acquireServiceSelectionLock(unit.path);
      try {
        // The installer writes state before the unit under this lease. Do not
        // acquire its state lease here: the installer takes that lease first.
        const selected = await readServiceUpdateLedger(this.#statePath);
        if (
          selected?.activeVersion !== this.#state.activeVersion ||
          selected.update?.id !== this.#state.update?.id ||
          selected.update?.status !== this.#state.update?.status
        ) {
          return;
        }
        const contents = decodeServiceUnit(await NodeFSP.readFile(unit.path));
        const installedBaseDir = serviceUnitBaseDirOf(contents);
        const real = (dir: string) => NodeFSP.realpath(dir).catch(() => NodePath.resolve(dir));
        if (
          installedBaseDir === undefined ||
          (await real(installedBaseDir)) !== (await real(this.#baseDir))
        ) {
          return;
        }
        const targetVersion = selected.launcherVersion ?? version;
        const targetExecutable = NodePath.basename(
          runtimePaths(this.#baseDir, targetVersion).entryPath,
        );
        const repointed = repointServiceUnit(contents, targetVersion, targetExecutable);
        if (repointed !== contents) {
          await replaceFileDurably(
            unit.path,
            unit.path.endsWith(".xml") ? encodeServiceTask(repointed) : repointed,
          );
        }
        // A previous rename may have succeeded before reload failed.
        await unit.reload();
      } finally {
        release();
      }
    } catch (error) {
      process.stderr.write(
        `[service-launcher] Could not point ${unit.path} at t3@${version}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  async #handlePreparedTimeout(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || pending?.status !== "pending" || this.#stopRequested) return;
    if (child.role === "probation") {
      if (child.health.nextProbeId === 1) await this.#failGeneration("deadline", child, true);
      return;
    }
    if (child.role !== "trial") {
      return;
    }
    this.#timer = undefined;
    await this.#returnToPrevious(pending, "rolled-back", "prepared-timeout", child);
  }

  async #handleExit(
    child: ManagedChild,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.#child !== child || this.#stopRequested || this.#stopping) return;
    this.#child = null;
    if (child.role === "probation") {
      if (code === STATE_DIR_OWNED_EXIT_CODE) {
        this.#clearTimer();
        const probation = this.#state.probation;
        if (probation !== undefined) {
          await this.#selectState({
            ...this.#state,
            probation: { ...probation, generationOpen: false, ownershipHold: true },
          });
        }
        this.#holdProbation("Another server acquired database ownership during probation.");
      } else {
        await this.#failGeneration("candidate-exited");
      }
      return;
    }
    if (code === STATE_DIR_OWNED_EXIT_CODE) {
      const pending = this.#state.update;
      if (pending?.status === "pending" && pending.capability === PROBATION_CAPABILITY) {
        await this.#selectState({ ...this.#state, update: { ...pending, ownershipHold: true } });
        this.#holdProbation("Another server acquired database ownership during the update.");
        return;
      }
      await this.#idleWhileStateDirOwned();
      return;
    }
    if (child.role === "trial") {
      this.#clearTimer();
      const pending = this.#state.update;
      if (pending?.status !== "pending") {
        throw new Error("Trial child exited without matching pending state.");
      }
      await this.#returnToPrevious(
        pending,
        "rolled-back",
        `candidate-exited:${String(code ?? signal ?? "unknown")}`,
      );
      return;
    }

    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      await this.#startTrial(pending);
      return;
    }
    if (
      await this.#deferForDiskSpace(() =>
        this.#startChild(child.version, "active", this.#state.update),
      )
    )
      return;
    throw new Error(`Active child exited unexpectedly (${String(code ?? signal ?? "unknown")}).`);
  }

  // Stay idle until the lock frees to avoid supervisor restart loops. A pending update resumes its
  // trial, since the other owner may have migrated the database past fromVersion. It stays pending
  // only once its backup is gone, so no later trial, even after a launcher restart, restores it over
  // the other owner's writes; exit 78 comes before the child opens the database.
  async #idleWhileStateDirOwned(): Promise<void> {
    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      const discarded = await discardDatabaseBackup(this.#baseDir, pending.id).then(
        () => true,
        () => false,
      );
      if (!discarded) {
        const next: ServiceState = {
          ...this.#state,
          activeVersion: pending.fromVersion,
          update: terminalUpdate({ pending, status: "failed", reason: "state-dir-owned" }),
        };
        await this.#selectState(next);
        await this.#repointServiceUnit(next.activeVersion);
      }
    }
    this.#releaseServing();
    this.#log(
      "[service-launcher] Another zxcz Code server owns this zxcz Code home. This service starts again once it stops.\n",
    );
    this.#stateDirFreeProbes = 0;
    // The interval also keeps Node alive: signal listeners alone do not.
    this.#timer = setInterval(
      () => this.#enqueue(() => this.#reclaimStateDir()),
      this.#stateDirOwnerPollMs,
    );
  }

  async #reclaimStateDir(): Promise<void> {
    if (this.#stopRequested) {
      this.#clearTimer();
      return;
    }
    if (this.#timer === undefined || this.#child !== null) return;
    const owned = await stateDirOwned(this.#baseDir);
    // A stop during the probe clears the timer.
    if (this.#timer === undefined) return;
    // A relaunching desktop app frees the home for a few seconds; leave it that gap.
    this.#stateDirFreeProbes = owned ? 0 : this.#stateDirFreeProbes + 1;
    if (this.#stateDirFreeProbes < 2) return;
    this.#clearTimer();
    await this.#claimServing();
    this.#log("[service-launcher] The zxcz Code home is free again. Starting the server.\n");
    const update = this.#state.update;
    if (update?.status === "pending") await this.#startTrial(update);
    else await this.#startChild(this.#state.activeVersion, "active", update);
  }

  async #returnToPrevious(
    pending: PendingServiceUpdate,
    status: "rolled-back" | "failed",
    reason: string,
    child?: ManagedChild,
  ): Promise<void> {
    this.#clearTimer();
    if (child !== undefined) {
      this.#child = null;
      await this.#terminate(child.process);
    }
    // A crash can leave a staged copy that holds the space the check below waits for.
    await stagedRestorePath(pending)
      .then(removeStagedRestore)
      .catch(() => undefined);
    if (
      pending.capability !== PROBATION_CAPABILITY &&
      (await this.#deferForDiskSpace(() => this.#returnToPrevious(pending, status, reason)))
    )
      return;
    const outcome = terminalUpdate({ pending, status, reason });
    const next: ServiceState = {
      ...this.#state,
      activeVersion: pending.fromVersion,
      update: outcome,
    };
    const candidateReason: ProbationFailureReason | undefined = reason.startsWith(
      "candidate-exited:",
    )
      ? "candidate-exited"
      : reason === "candidate-start-failed" ||
          reason === "prepared-timeout" ||
          reason === "readiness"
        ? reason
        : undefined;
    if (pending.capability === PROBATION_CAPABILITY) {
      try {
        await this.#withSelection((selected) =>
          this.#withDatabaseOwnership(async () => {
            const quarantine =
              candidateReason === undefined
                ? selected.quarantine
                : this.#quarantine(selected, pending, candidateReason);
            const ledger = quarantine === undefined ? {} : { quarantine };
            if (pending.rollbackReason === undefined) {
              await this.#writeSelection({
                ...this.#state,
                ...ledger,
                update: { ...pending, rollbackReason: reason },
              });
            }
            if (pending.trialStarted === true)
              await restoreDatabaseBackup(this.#baseDir, pending, this.#backupSpaceProbe);
            await this.#writeSelection({ ...next, ...ledger });
          }),
        );
      } catch (cause) {
        if (cause === databaseOwnershipConflict) {
          const update = this.#state.update;
          if (update?.status === "pending") {
            await this.#selectState({ ...this.#state, update: { ...update, ownershipHold: true } });
          }
        }
        this.#holdProbation(cause instanceof Error ? cause.message : String(cause));
        return;
      }
    } else {
      if (reason !== "db-backup-failed")
        await restoreDatabaseBackup(this.#baseDir, pending, this.#backupSpaceProbe);
      await this.#selectState(next);
    }
    await discardDatabaseBackup(this.#baseDir, pending.id).catch(() => undefined);
    try {
      await this.#startChild(next.activeVersion, "active", outcome);
    } finally {
      await this.#repointServiceUnit(next.activeVersion);
    }
  }
}

/** Task Scheduler cannot set variables or redirect output, so a Windows task passes them as flags. */
export interface LauncherOptions {
  readonly baseDir?: string | undefined;
  readonly logFile?: string | undefined;
  readonly serviceUnit?: string | undefined;
}

export async function main(options: LauncherOptions = {}): Promise<void> {
  const nonBlank = (value: string | undefined) =>
    value !== undefined && value.trim() !== "" ? value : undefined;
  const baseDir = nonBlank(options.baseDir) ?? readZxczEnv(process.env, "HOME");
  if (baseDir === undefined) {
    throw new Error("ZXCZ_HOME (or T3CODE_HOME) is required by the zxcz Code service launcher.");
  }
  const installBinDir = readZxczEnv(process.env, "INSTALL_BIN_DIR")?.trim() || undefined;
  const output =
    options.logFile === undefined ? undefined : NodeFS.openSync(options.logFile, "a", 0o600);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const windows = process.platform === "win32";
  let logTimer: NodeJS.Timeout | undefined;
  // A failed stderr write (ENOSPC on a redirected log) is emitted asynchronously; without a listener it is fatal.
  process.stderr.on("error", () => undefined);
  try {
    // What the service manager started the launcher with. It locates the unit; service.env
    // changes only what the server gets.
    const managerEnvironment = {
      ...process.env,
      ZXCZ_HOME: baseDir,
      T3CODE_HOME: baseDir,
      ...(installBinDir === undefined
        ? {}
        : {
            ZXCZ_INSTALL_BIN_DIR: installBinDir,
            T3CODE_INSTALL_BIN_DIR: installBinDir,
          }),
      ...(options.serviceUnit === undefined ? {} : { [SERVICE_UNIT_ENV]: options.serviceUnit }),
    };
    const environment = await readServiceEnvironment(baseDir, managerEnvironment);
    const statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    const serviceUnit = await serviceUnitFromEnvironment(managerEnvironment);
    const state = await recoverServiceState(baseDir, statePath, serviceUnit);
    const logPath = await serviceLogPath(options, serviceUnit);
    if (logPath !== undefined) {
      await boundServiceLog(logPath);
      logTimer = setInterval(
        () => void boundServiceLog(logPath),
        SERVICE_LOG_CHECK_INTERVAL_MS,
      ).unref();
    }
    const executableVersion = NodePath.basename(NodePath.dirname(process.execPath));
    const launcher = new Launcher(baseDir, state, {
      environment,
      ...(isExactServiceVersion(executableVersion) ? { launcherVersion: executableVersion } : {}),
      ...(serviceUnit === undefined ? {} : { serviceUnit }),
      ...(output === undefined ? {} : { output }),
      lockPath: serviceLauncherLockPath(baseDir),
    });
    // Ending a scheduled task kills its console host without a signal; the console read fails instead.
    const watchConsole = windows && process.stdin.isTTY === true;
    const onConsoleLost = () => void launcher.stop("SIGTERM");
    if (watchConsole) {
      process.stdin.on("error", () => undefined);
      process.stdin.once("close", onConsoleLost);
      process.stdin.resume();
    }
    try {
      await launcher.run();
    } finally {
      if (watchConsole) {
        process.stdin.off("close", onConsoleLost);
        process.stdin.destroy();
      }
    }
  } catch (cause) {
    if (output !== undefined) {
      NodeFS.writeSync(
        output,
        `[service-launcher] ${cause instanceof Error ? cause.message : String(cause)}\n`,
      );
    }
    // Agents the server left behind keep the console host, and so the task, running; ending it
    // lets the next repeating trigger start the service again.
    if (windows && options.serviceUnit !== undefined) {
      const taskName = serviceTaskName(process.env.USERDOMAIN ?? "", process.env.USERNAME ?? "");
      NodeChildProcess.spawnSync(SCHTASKS(), ["/End", "/TN", taskName], {
        stdio: "ignore",
        windowsHide: true,
      });
    }
    throw cause;
  } finally {
    clearInterval(logTimer);
    if (output !== undefined) NodeFS.closeSync(output);
  }
}
