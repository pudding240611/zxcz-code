// @effect-diagnostics nodeBuiltinImport:off -- runs synchronously before Vite/Vitest/knip start, outside Effect.
// @effect-diagnostics globalTimers:off -- the wait notice runs inside Vitest global setup, outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** Set while a process tree holds the lock, so nested heavy checks run inside it instead of deadlocking. */
export const HEAVY_CHECK_LOCK_HELD_ENV = "ZXCZ_HEAVY_CHECK_LOCK_HELD";
/** A lock file path to share, or `off` to disable queueing. */
export const HEAVY_CHECK_LOCK_ENV = "ZXCZ_HEAVY_CHECK_LOCK";
const LEGACY_HEAVY_CHECK_LOCK_HELD_ENV = "T3CODE_HEAVY_CHECK_LOCK_HELD";
const LEGACY_HEAVY_CHECK_LOCK_ENV = "T3CODE_HEAVY_CHECK_LOCK";

function readPreferredEnv(
  env: NodeJS.ProcessEnv,
  primaryName: string,
  legacyName: string,
): string | undefined {
  const primary = env[primaryName];
  if (primary !== undefined && primary.trim() !== "") return primary;
  const legacy = env[legacyName];
  if (legacy !== undefined && legacy.trim() !== "") return legacy;
  return undefined;
}

const SHARED_LOCK_DIR = "/tmp";

/** Vitest `globalSetup` entry that queues a test run behind other worktrees' heavy checks. */
export const heavyCheckLockGlobalSetup = NodeURL.fileURLToPath(
  new URL("../heavy-check-lock.globalSetup.ts", import.meta.url),
);

export type HeavyCheckLockPlan =
  | { readonly kind: "skip"; readonly reason: "held" | "disabled" | "unsupported" }
  | { readonly kind: "lock"; readonly path: string };

export function planHeavyCheckLock(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly hasFlock: boolean;
}): HeavyCheckLockPlan {
  if (
    readPreferredEnv(
      input.env,
      HEAVY_CHECK_LOCK_HELD_ENV,
      LEGACY_HEAVY_CHECK_LOCK_HELD_ENV,
    )?.trim() === "1"
  ) {
    return { kind: "skip", reason: "held" };
  }
  const configured = readPreferredEnv(
    input.env,
    HEAVY_CHECK_LOCK_ENV,
    LEGACY_HEAVY_CHECK_LOCK_ENV,
  )?.trim();
  if (configured === "off" || configured === "0") return { kind: "skip", reason: "disabled" };
  if (input.platform === "win32" || !input.hasFlock) return { kind: "skip", reason: "unsupported" };
  // A fixed per-user path, never $TMPDIR: test setups and agents point TMPDIR at per-worktree or
  // per-run directories, which would give every process its own lock and queue nothing.
  const path =
    configured && configured.length > 0
      ? configured
      : NodePath.posix.join(SHARED_LOCK_DIR, `t3code-heavy-checks-${input.uid ?? "user"}.lock`);
  return { kind: "lock", path };
}

let flockAvailable: boolean | undefined;
function hasFlock(): boolean {
  flockAvailable ??=
    NodeChildProcess.spawnSync("flock", ["--version"], { stdio: "ignore" }).status === 0;
  return flockAvailable;
}

export function currentHeavyCheckLockPlan(): HeavyCheckLockPlan {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before any Effect runtime exists; tests call planHeavyCheckLock with an explicit platform.
  const platform = NodeOS.platform();
  return planHeavyCheckLock({
    env: process.env,
    platform,
    uid: process.getuid?.(),
    hasFlock: platform !== "win32" && hasFlock(),
  });
}

function announceWait(label: string, path: string) {
  process.stderr.write(
    `[heavy-check-lock] ${label}: waiting for another worktree's heavy check to finish (${path})\n`,
  );
}

/** Runs `command` under the shared lock and returns its exit status. */
export function runWithHeavyCheckLock(command: ReadonlyArray<string>, label: string): number {
  const [executable, ...args] = command;
  if (executable === undefined) throw new Error("runWithHeavyCheckLock needs a command.");
  const plan = currentHeavyCheckLockPlan();
  const run = (file: string, argv: ReadonlyArray<string>, env: NodeJS.ProcessEnv) => {
    const result = NodeChildProcess.spawnSync(file, argv, { stdio: "inherit", env });
    if (result.error) throw result.error;
    if (result.signal) return 128 + (NodeOS.constants.signals[result.signal] ?? 1);
    return result.status ?? 1;
  };
  if (plan.kind === "skip") return run(executable, args, process.env);
  const env = {
    ...process.env,
    [HEAVY_CHECK_LOCK_HELD_ENV]: "1",
    [LEGACY_HEAVY_CHECK_LOCK_HELD_ENV]: "1",
  };
  // exit 75 from `flock -n -E 75 ... true` means another process holds the lock.
  const probe = NodeChildProcess.spawnSync("flock", ["-n", "-E", "75", plan.path, "true"], {
    stdio: "ignore",
  });
  if (probe.status === 75) announceWait(label, plan.path);
  return run("flock", ["-x", plan.path, executable, ...args], env);
}

interface ProcessLockState {
  refs: number;
  ready: Promise<void>;
  release: () => void;
}

// Vitest can run a root and several project global setups in one process, possibly at once.
// Share a single holder per process so they never queue behind each other.
const processLockKey = Symbol.for("t3code.heavyCheckLock");
type LockGlobal = { [processLockKey]?: ProcessLockState };

function startHolder(label: string, path: string): ProcessLockState {
  const holder = NodeChildProcess.spawn(
    "flock",
    ["-x", path, "sh", "-c", "echo locked; exec cat >/dev/null"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  // Never keep the host process alive; its exit closes stdin and frees the lock.
  holder.unref();
  const waitNotice = setTimeout(() => announceWait(label, path), 1_000);
  const ready = new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("exit", (code) => reject(new Error(`flock exited with ${code} before locking`)));
    holder.stdout.once("data", () => resolve());
  }).finally(() => {
    clearTimeout(waitNotice);
    holder.removeAllListeners("exit");
    holder.stdout.destroy();
    (holder.stdin as unknown as { unref?: () => void }).unref?.();
  });
  return { refs: 0, ready, release: () => holder.stdin.end() };
}

/**
 * Holds the shared lock from inside a long-lived Node process (e.g. Vitest global setup).
 * A `flock` child keeps the lock while its stdin stays open, so the OS frees it if this process dies.
 */
export async function acquireHeavyCheckLock(label: string): Promise<() => void> {
  const scope = globalThis as LockGlobal;
  let state = scope[processLockKey];
  if (state === undefined) {
    const plan = currentHeavyCheckLockPlan();
    if (plan.kind === "skip") return () => {};
    state = startHolder(label, plan.path);
    scope[processLockKey] = state;
  }
  const owned = state;
  owned.refs += 1;
  try {
    await owned.ready;
  } catch (error) {
    owned.refs -= 1;
    if (scope[processLockKey] === owned) delete scope[processLockKey];
    throw error;
  }
  process.env[HEAVY_CHECK_LOCK_HELD_ENV] = "1";
  process.env[LEGACY_HEAVY_CHECK_LOCK_HELD_ENV] = "1";
  let released = false;
  return () => {
    if (released) return;
    released = true;
    owned.refs -= 1;
    if (owned.refs > 0) return;
    if (scope[processLockKey] === owned) delete scope[processLockKey];
    delete process.env[HEAVY_CHECK_LOCK_HELD_ENV];
    delete process.env[LEGACY_HEAVY_CHECK_LOCK_HELD_ENV];
    owned.release();
  };
}
