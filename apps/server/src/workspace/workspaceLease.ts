import { isNetworkPath } from "@t3tools/shared/path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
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

// Touching a network path from Windows signs in to its host, so those stay as written.
export const canonicalizeExistingAncestor = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  target.length === 0 || isNetworkPath(target)
    ? Effect.succeed(target)
    : canonicalizePath(fileSystem, path, target);

/**
 * Returns every prefix-canonicalized spelling of `target` so multi-hop symlink
 * chains (e.g. a worktree alias followed by an outbound symlink and its
 * descendants) still overlap the real worktree root during occupancy and lease checks.
 */
export const allPathSpellings = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  if (target.length === 0 || isNetworkPath(target)) return [target];
  const resolved = path.resolve(target);
  const spellings = new Set<string>([resolved]);
  let prefix = resolved;
  while (true) {
    const canonicalPrefix = yield* canonicalizeExistingAncestor(fileSystem, path, prefix);
    const suffix = path.relative(prefix, resolved);
    spellings.add(suffix.length === 0 ? canonicalPrefix : path.join(canonicalPrefix, suffix));
    const parent = path.dirname(prefix);
    if (parent === prefix) break;
    prefix = parent;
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
