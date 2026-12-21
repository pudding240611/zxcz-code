// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { readZxczEnv } from "@t3tools/shared/zxczEnv";
import * as Effect from "effect/Effect";

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;
export const RESTRICTIVE_UMASK = 0o077;

const TRUTHY_ENV_VALUES = new Set(["1", "true", "yes"]);

function isTruthyEnv(value: string | undefined): boolean {
  return value !== undefined && TRUTHY_ENV_VALUES.has(value.trim().toLowerCase());
}

function shouldSkipRestrictiveUmask(env: NodeJS.ProcessEnv = process.env): boolean {
  if (Boolean(env.VITEST) || env.NODE_ENV === "test") return true;
  if (isTruthyEnv(readZxczEnv(env, "KEEP_UMASK"))) return true;
  return false;
}

export const applyRestrictiveUmask = Effect.fnUntraced(function* (options?: {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly setUmask?: (mask: number) => number;
}) {
  const platform = options?.platform ?? (yield* HostProcess.Platform);
  if (platform === "win32") return undefined;
  const env = options?.env ?? process.env;
  if (shouldSkipRestrictiveUmask(env)) return undefined;
  const setUmask = options?.setUmask ?? ((mask: number) => process.umask(mask));
  return setUmask(RESTRICTIVE_UMASK);
});

interface TightenPermissionsResult {
  readonly tightened: number;
  readonly failures: number;
}

function isEnoent(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}

// Strips group and world bits from files and directories under stateDir without following symlinks.
async function tightenStateDirPermissionsPosix(
  stateDir: string,
): Promise<TightenPermissionsResult> {
  let rootStat: NodeFS.Stats;
  try {
    rootStat = await NodeFS.promises.lstat(stateDir);
  } catch (cause) {
    return { tightened: 0, failures: isEnoent(cause) ? 0 : 1 };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { tightened: 0, failures: 0 };
  }

  let tightened = 0;
  let failures = 0;

  if ((rootStat.mode & 0o077) !== 0) {
    try {
      await NodeFS.promises.chmod(stateDir, rootStat.mode & 0o700);
      tightened += 1;
    } catch (cause) {
      if (!isEnoent(cause)) failures += 1;
    }
  }

  const queue: Array<string> = [stateDir];
  while (queue.length > 0) {
    const currentDir = queue.pop()!;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = await NodeFS.promises.readdir(currentDir, { withFileTypes: true });
    } catch (cause) {
      if (!isEnoent(cause)) failures += 1;
      continue;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const entryPath = NodePath.join(currentDir, entry.name);
      let stat: NodeFS.Stats;
      try {
        stat = await NodeFS.promises.lstat(entryPath);
      } catch (cause) {
        if (!isEnoent(cause)) failures += 1;
        continue;
      }
      if (stat.isSymbolicLink()) continue;

      if (stat.isDirectory()) {
        if ((stat.mode & 0o077) !== 0) {
          try {
            await NodeFS.promises.chmod(entryPath, stat.mode & 0o700);
            tightened += 1;
          } catch (cause) {
            if (!isEnoent(cause)) failures += 1;
          }
        }
        queue.push(entryPath);
      } else if (stat.isFile()) {
        if ((stat.mode & 0o077) !== 0) {
          try {
            await NodeFS.promises.chmod(entryPath, stat.mode & 0o700);
            tightened += 1;
          } catch (cause) {
            if (!isEnoent(cause)) failures += 1;
          }
        }
      }
    }
  }

  return { tightened, failures };
}

export const tightenStateDirPermissions = Effect.fn("filePermissions.tightenStateDirPermissions")(
  function* (stateDir: string) {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32")
      return { tightened: 0, failures: 0 } satisfies TightenPermissionsResult;
    return yield* Effect.promise(() => tightenStateDirPermissionsPosix(stateDir));
  },
);
