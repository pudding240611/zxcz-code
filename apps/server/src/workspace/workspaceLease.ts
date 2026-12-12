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
  readonly traversedLinks: ReadonlyArray<string>;
  readonly kind: "restore" | "turn-start" | "worktree-remove" | "worktree-bind";
}

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative preserves trailing spaces/NBSP and POSIX backslashes, unlike trimmed prefix checks.
export const containsPath = (path: Path.Path, parent: string, child: string) => {
  const left = path.sep === "\\" ? parent.toLowerCase() : parent;
  const right = path.sep === "\\" ? child.toLowerCase() : child;
  const relative = path.relative(left, right);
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
    (a.cwds.some((aCwd) =>
      b.cwds.some((bCwd) => containsPath(path, aCwd, bCwd) || containsPath(path, bCwd, aCwd)),
    ) ||
      a.cwds.some((aCwd) => b.traversedLinks.some((link) => containsPath(path, aCwd, link))) ||
      b.cwds.some((bCwd) => a.traversedLinks.some((link) => containsPath(path, bCwd, link))))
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

const splitPathSegments = (path: Path.Path, raw: string) =>
  (path.sep === "\\" ? raw.split(/[/\\]+/) : raw.split("/")).filter(
    (segment) => segment.length > 0,
  );

const splitRawPath = (path: Path.Path, raw: string) => {
  if (path.isAbsolute(raw)) {
    const { root } = path.parse(raw);
    return { root, segments: splitPathSegments(path, raw.slice(root.length)) };
  }
  const cwd = path.resolve(".");
  const { root } = path.parse(cwd);
  const cwdSegments = splitPathSegments(path, cwd.slice(root.length));
  const relSegments = splitPathSegments(path, raw);
  return { root, segments: [...cwdSegments, ...relSegments] };
};

export interface SymlinkHopExpansion {
  readonly spellings: ReadonlyArray<string>;
  readonly traversedLinks: ReadonlyArray<string>;
  readonly resolved: string;
  readonly hitNetworkPath: boolean;
  readonly hitLoopOrLimit: boolean;
}

/**
 * Expands symlinks left-to-right before collapsing `..` and without touching network
 * targets, collecting every intermediate spelling for occupancy and lease checks.
 */
export const expandSymlinkHops = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.fn.Return<SymlinkHopExpansion> {
  if (target.length === 0 || isNetworkPath(target)) {
    return {
      spellings: [target],
      traversedLinks: [],
      resolved: target,
      hitNetworkPath: isNetworkPath(target),
      hitLoopOrLimit: false,
    };
  }
  const initial = splitRawPath(path, target);
  let currentRoot = initial.root;
  let stack: Array<string> = [];
  const queue: Array<string> = [...initial.segments];
  const spellings = new Set<string>([path.resolve(target)]);
  const traversedLinks = new Set<string>();
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) {
        traversedLinks.add(path.join(currentRoot, ...stack));
      }
      stack.pop();
      continue;
    }
    const candidate = path.join(currentRoot, ...stack, seg);
    const stat = yield* fileSystem.lstat(candidate).pipe(Effect.option);
    if (Option.isNone(stat)) {
      const remaining = [seg, ...queue];
      for (const part of remaining) {
        if (part === "" || part === ".") continue;
        if (part === "..") {
          if (stack.length > 0) {
            traversedLinks.add(path.join(currentRoot, ...stack));
          }
          stack.pop();
        } else stack.push(part);
      }
      const finalPath = path.join(currentRoot, ...stack);
      spellings.add(finalPath);
      return {
        spellings: [...spellings],
        traversedLinks: [...traversedLinks],
        resolved: finalPath,
        hitNetworkPath: isNetworkPath(finalPath),
        hitLoopOrLimit: false,
      };
    }
    if (stat.value.type !== "SymbolicLink") {
      stack.push(seg);
      continue;
    }
    traversedLinks.add(candidate);
    // Record the spelling reaching this symlink before substituting its target so
    // an outbound link inside a worktree still yields a spelling inside that worktree.
    const previewTail = queue.filter((part) => part !== "" && part !== ".");
    if (!previewTail.includes("..")) {
      spellings.add(path.join(currentRoot, ...stack, seg, ...previewTail));
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) {
      const stoppedAt = path.join(currentRoot, ...stack, seg);
      spellings.add(stoppedAt);
      return {
        spellings: [...spellings],
        traversedLinks: [...traversedLinks],
        resolved: stoppedAt,
        hitNetworkPath: false,
        hitLoopOrLimit: true,
      };
    }
    const linkTarget = yield* fileSystem.readLink(candidate).pipe(Effect.option);
    if (Option.isNone(linkTarget)) {
      const stoppedAt = path.join(currentRoot, ...stack, seg);
      spellings.add(stoppedAt);
      return {
        spellings: [...spellings],
        traversedLinks: [...traversedLinks],
        resolved: stoppedAt,
        hitNetworkPath: false,
        hitLoopOrLimit: false,
      };
    }
    if (isNetworkPath(linkTarget.value)) {
      const stoppedAt = path.join(currentRoot, ...stack, seg);
      return {
        spellings: [...spellings],
        traversedLinks: [...traversedLinks],
        resolved: stoppedAt,
        hitNetworkPath: true,
        hitLoopOrLimit: false,
      };
    }
    if (path.isAbsolute(linkTarget.value)) {
      const parsedTarget = splitRawPath(path, linkTarget.value);
      if (isNetworkPath(parsedTarget.root)) {
        const stoppedAt = path.join(currentRoot, ...stack, seg);
        return {
          spellings: [...spellings],
          traversedLinks: [...traversedLinks],
          resolved: stoppedAt,
          hitNetworkPath: true,
          hitLoopOrLimit: false,
        };
      }
      currentRoot = parsedTarget.root;
      stack = [];
      queue.unshift(...parsedTarget.segments);
    } else {
      const relSegments = splitPathSegments(path, linkTarget.value);
      queue.unshift(...relSegments);
    }
  }
  const resolved = path.join(currentRoot, ...stack);
  spellings.add(resolved);
  return {
    spellings: [...spellings],
    traversedLinks: [...traversedLinks],
    resolved,
    hitNetworkPath: isNetworkPath(resolved),
    hitLoopOrLimit: false,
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

export const allPathSpellingsWithLinks = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  if (target.length === 0 || isNetworkPath(target)) {
    return { spellings: [target], traversedLinks: [] as ReadonlyArray<string> };
  }
  const expanded = yield* expandSymlinkHops(fileSystem, path, target);
  const spellings = new Set<string>(expanded.spellings);
  if (!expanded.hitNetworkPath && !expanded.hitLoopOrLimit) {
    spellings.add(yield* canonicalizePath(fileSystem, path, expanded.resolved));
  }
  return { spellings: [...spellings], traversedLinks: expanded.traversedLinks };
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
  const { spellings } = yield* allPathSpellingsWithLinks(fileSystem, path, target);
  return spellings;
});

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    allPathSpellingsWithLinks(fileSystem, path, cwd).pipe(
      Effect.flatMap(({ spellings: cwds, traversedLinks }) => {
        const reservation: Reservation = { cwds, traversedLinks, kind };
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
