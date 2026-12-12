import { isNetworkPath } from "@t3tools/shared/path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    leases.set(cwd, lease);
    lease.users++;
    return lease.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lease.users--;
          if (lease.users === 0) leases.delete(cwd);
        }),
      ),
    );
  });

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly cwds: ReadonlyArray<string>;
  readonly kind: "restore" | "turn-start" | "worktree-remove" | "worktree-bind";
}

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
const contains = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) => {
  const excludes =
    a.kind === "worktree-remove" ||
    b.kind === "worktree-remove" ||
    (a.kind === "restore" && (b.kind === "restore" || b.kind === "turn-start")) ||
    (b.kind === "restore" && a.kind === "turn-start");
  return (
    excludes &&
    a.cwds.some((aCwd) =>
      b.cwds.some((bCwd) => contains(path, aCwd, bCwd) || contains(path, bCwd, aCwd)),
    )
  );
};

const reserve = (path: Path.Path, reservation: Reservation): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) {
        return Deferred.await(reservationReleased).pipe(Effect.andThen(reserve(path, reservation)));
      }
    }
    reservations.add(reservation);
    return Effect.void;
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (!reservations.delete(reservation)) return;
    const released = reservationReleased;
    reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

// A worktree removed by storage cleanup or pointing to a missing subdirectory
// may not exist yet, so resolve its nearest existing ancestor: a symlink alias
// above it must still canonicalize the same on both sides.
const canonicalizePath = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalizePath(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const MAX_SYMLINK_HOPS = 40;

const splitPathFromRoot = (path: Path.Path, resolved: string) => {
  const { root } = path.parse(resolved);
  const rest = resolved.slice(root.length);
  const segments = rest.split(/[/\\]+/).filter((segment) => segment.length > 0);
  return { root, segments };
};

export interface SymlinkHopExpansion {
  readonly spellings: ReadonlyArray<string>;
  readonly resolved: string;
  readonly hitNetworkPath: boolean;
  readonly hitLoopOrLimit: boolean;
}

/**
 * Walks `target` left-to-right expanding one symbolic link hop at a time via
 * `lstat`/`readLink` without following network targets, collecting every
 * intermediate spelling so multi-hop symlink chains still overlap worktree roots.
 */
export const expandSymlinkHops = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.fn.Return<SymlinkHopExpansion> {
  if (target.length === 0 || isNetworkPath(target)) {
    return {
      spellings: [target],
      resolved: target,
      hitNetworkPath: isNetworkPath(target),
      hitLoopOrLimit: false,
    };
  }
  let current = path.resolve(target);
  const spellings = new Set<string>([current]);
  let hops = 0;
  while (hops < MAX_SYMLINK_HOPS) {
    const { root, segments } = splitPathFromRoot(path, current);
    let prefix = root;
    let expanded = false;
    for (let index = 0; index < segments.length; index++) {
      prefix = path.join(prefix, segments[index]!);
      const stat = yield* fileSystem.lstat(prefix).pipe(Effect.option);
      if (Option.isNone(stat)) break;
      if (stat.value.type !== "SymbolicLink") continue;
      const linkTarget = yield* fileSystem.readLink(prefix).pipe(Effect.option);
      if (Option.isNone(linkTarget)) break;
      if (isNetworkPath(linkTarget.value)) {
        return {
          spellings: [...spellings],
          resolved: current,
          hitNetworkPath: true,
          hitLoopOrLimit: false,
        };
      }
      const resolvedPrefix = path.resolve(path.dirname(prefix), linkTarget.value);
      if (isNetworkPath(resolvedPrefix)) {
        return {
          spellings: [...spellings],
          resolved: current,
          hitNetworkPath: true,
          hitLoopOrLimit: false,
        };
      }
      const rest = segments.slice(index + 1);
      const next = rest.length === 0 ? resolvedPrefix : path.join(resolvedPrefix, ...rest);
      if (spellings.has(next)) {
        return {
          spellings: [...spellings],
          resolved: current,
          hitNetworkPath: false,
          hitLoopOrLimit: true,
        };
      }
      spellings.add(next);
      current = next;
      hops += 1;
      expanded = true;
      break;
    }
    if (!expanded) {
      return {
        spellings: [...spellings],
        resolved: current,
        hitNetworkPath: false,
        hitLoopOrLimit: false,
      };
    }
  }
  return {
    spellings: [...spellings],
    resolved: current,
    hitNetworkPath: false,
    hitLoopOrLimit: true,
  };
});

/** Resolves `target` via `realPath` only after verifying no symlink hop targets a network path. */
export const resolveSafeLocalPath = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.fn.Return<Option.Option<string>> {
  if (target.length === 0 || isNetworkPath(target)) return Option.none();
  const expanded = yield* expandSymlinkHops(fileSystem, path, target);
  if (expanded.hitNetworkPath || expanded.hitLoopOrLimit || isNetworkPath(expanded.resolved)) {
    return Option.none();
  }
  const physical = yield* fileSystem.realPath(expanded.resolved).pipe(Effect.option);
  if (Option.isNone(physical) || isNetworkPath(physical.value)) return Option.none();
  return physical;
});

// Touching a network path from Windows signs in to its host, so those stay as written.
export const canonicalizeExistingAncestor = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.fn.Return<string> {
  if (target.length === 0 || isNetworkPath(target)) return target;
  const expanded = yield* expandSymlinkHops(fileSystem, path, target);
  if (expanded.hitNetworkPath || expanded.hitLoopOrLimit) return expanded.resolved;
  return yield* canonicalizePath(fileSystem, path, expanded.resolved);
});

/**
 * Returns every intermediate and canonical spelling of `target` so multi-hop symlink
 * chains (including links whose target enters a worktree before hopping back out)
 * still overlap the real worktree root during occupancy and lease checks.
 */
export const allPathSpellings = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  if (target.length === 0 || isNetworkPath(target)) return [target];
  const expanded = yield* expandSymlinkHops(fileSystem, path, target);
  const spellings = new Set<string>(expanded.spellings);
  if (!expanded.hitNetworkPath && !expanded.hitLoopOrLimit) {
    spellings.add(yield* canonicalizePath(fileSystem, path, expanded.resolved));
  }
  return [...spellings];
});

const reservationPaths = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
) {
  return yield* allPathSpellings(fileSystem, path, cwd);
});

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    reservationPaths(fileSystem, path, cwd).pipe(
      Effect.flatMap((cwds) => {
        const reservation: Reservation = { cwds, kind };
        return reserve(path, reservation).pipe(
          Effect.andThen(effect),
          Effect.ensuring(release(reservation)),
        );
      }),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Waits out overlapping restores; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");

/** Exclusive over overlapping workspaces while removing a worktree after checking occupancy. */
export const withWorktreeRemoveReservation = withReservation("worktree-remove");

/** Waits out overlapping worktree removals while binding a thread to a worktree. */
export const withWorktreeBindReservation = withReservation("worktree-bind");
