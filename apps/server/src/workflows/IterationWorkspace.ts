// @effect-diagnostics nodeBuiltinImport:off -- Ownership checks use no-follow stats and exclusive file creation.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { stableStringify } from "@t3tools/shared/relaySigning";
import type { ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isSameRevision, RevisionVerification } from "./RevisionVerification.ts";
import {
  Fingerprint,
  GitRevision,
  type VerificationRecipe,
  WorkspaceRevision,
} from "./verificationRecord.ts";

export const IterationCheckout = Schema.Struct({
  path: Schema.String.check(Schema.isMaxLength(4096)),
  branch: Schema.String.check(Schema.isMaxLength(120)),
});
const Reservation = Schema.Struct({
  root: Schema.String,
  common: Schema.String,
  base: GitRevision,
  identity: Schema.optionalKey(Fingerprint),
});
const readReservation = Schema.decodeUnknownSync(Schema.fromJsonString(Reservation));
const isFingerprint = Schema.is(Fingerprint);
const isGitRevision = Schema.is(GitRevision);

export const IterationCandidate = Schema.Struct({
  revision: WorkspaceRevision,
  tree: GitRevision,
});
type Candidate = typeof IterationCandidate.Type;
interface Key {
  readonly projectId: ProjectId;
  readonly runId: string;
  readonly baseRevision: string;
}
interface KeepInput extends Key {
  readonly candidate: Candidate;
  readonly verificationId: string;
}
type Recipe = typeof VerificationRecipe.Type;

export class IterationWorkspaceError extends Schema.TaggedError<IterationWorkspaceError>()(
  "IterationWorkspaceError",
  {
    reason: Schema.Literals([
      "project_unavailable",
      "ownership_uncertain",
      "revision_changed",
      "git_failed",
    ]),
  },
) {}

export class IterationWorkspace extends Context.Service<
  IterationWorkspace,
  {
    readonly base: (projectId: ProjectId) => Effect.Effect<string, IterationWorkspaceError>;
    readonly prepare: (
      input: Key,
    ) => Effect.Effect<typeof IterationCheckout.Type, IterationWorkspaceError>;
    readonly stage: (
      input: Key,
      recipe?: Recipe,
    ) => Effect.Effect<Candidate, IterationWorkspaceError>;
    readonly inspect: (
      input: Key,
      recipe?: Recipe,
    ) => Effect.Effect<Candidate, IterationWorkspaceError>;
    readonly finalize: (
      input: KeepInput,
      recipe: Recipe,
    ) => Effect.Effect<Candidate, IterationWorkspaceError>;
    readonly target: (
      input: Key,
    ) => Effect.Effect<typeof IterationCheckout.Type, IterationWorkspaceError>;
    readonly rollback: (input: Key | KeepInput) => Effect.Effect<void, IterationWorkspaceError>;
  }
>()("t3/workflows/IterationWorkspace") {}

const fail = (reason: IterationWorkspaceError["reason"]) => new IterationWorkspaceError({ reason });
const ownership = fail("ownership_uncertain");
const stale = fail("revision_changed");
const onDisk = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: () => ownership });
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const statIfPresent = async (path: string) => {
  try {
    return await NodeFSP.lstat(path);
  } catch (error) {
    if (!missing(error)) throw error;
    return null;
  }
};
const localCommitMessage = (id: string) =>
  `fix: implement accepted optimization proposal\n\nVerification record: ${id}`;

export const layer = Layer.effect(
  IterationWorkspace,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const vcs = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const verification = yield* RevisionVerification;
    const config = yield* ServerConfig.ServerConfig;
    const runLocks = new Map<string, { readonly lock: Semaphore.Semaphore; waiters: number }>();
    const withRunLock = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        let entry = runLocks.get(runId);
        if (entry === undefined) {
          entry = { lock: Semaphore.makeUnsafe(1), waiters: 0 };
          runLocks.set(runId, entry);
        }
        entry.waiters += 1;
        const current = entry;
        return current.lock.withPermit(effect).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              current.waiters -= 1;
              if (current.waiters === 0 && runLocks.get(runId) === current) {
                runLocks.delete(runId);
              }
            }),
          ),
        );
      });

    const git = (cwd: string, args: readonly string[], allowNonZeroExit = false) =>
      vcs
        .run({
          operation: "IterationWorkspace.git",
          command: "git",
          args: [
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.filemode=true",
            ...args,
          ],
          cwd,
          allowNonZeroExit,
          outputMode: "error",
        })
        .pipe(Effect.mapError(() => fail("git_failed")));

    const projectRoot = Effect.fn("IterationWorkspace.projectRoot")(function* (
      projectId: ProjectId,
    ) {
      const project = Option.getOrUndefined(
        yield* projects.get(projectId).pipe(Effect.mapError(() => fail("project_unavailable"))),
      );
      if (
        project === undefined ||
        project.archivedAt !== null ||
        project.trackedFolders.length > 0 ||
        (yield* HostProcess.Platform) === "win32"
      ) {
        return yield* fail("project_unavailable");
      }
      const root = yield* onDisk(() => NodeFSP.realpath(project.workspaceRoot));
      const top = (yield* git(root, ["rev-parse", "--show-toplevel"])).stdout.trimEnd();
      if (top !== root) return yield* fail("project_unavailable");
      return root;
    });

    const commonDir = (path: string) =>
      git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
        Effect.flatMap(({ stdout }) => onDisk(() => NodeFSP.realpath(stdout.trimEnd()))),
      );

    const base = Effect.fn("IterationWorkspace.base")(function* (projectId: ProjectId) {
      const root = yield* projectRoot(projectId);
      const revision = (yield* git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
      if (!isGitRevision(revision)) return yield* stale;
      const tree = yield* git(root, [
        "ls-tree",
        "--full-tree",
        "-r",
        "--format=%(objectmode)",
        revision,
      ]);
      if (tree.stdout.split("\n").includes("160000")) return yield* fail("project_unavailable");
      return revision;
    });

    const location = Effect.fn("IterationWorkspace.location")(function* (input: Key) {
      if (!isGitRevision(input.baseRevision)) return yield* ownership;
      const slug = NodeCrypto.createHash("sha256").update(input.runId).digest("hex").slice(0, 32);
      const managed = yield* onDisk(() => NodeFSP.realpath(config.worktreesDir));
      const folder = NodePath.join(managed, `iteration-${slug}`);
      return {
        folder,
        path: NodePath.join(folder, "checkout"),
        marker: NodePath.join(folder, "owner.json"),
        branch: `t3/iteration/${slug}`,
        base: input.baseRevision,
      };
    });
    type Location = Effect.Success<ReturnType<typeof location>>;
    type CheckoutLocation = Location & Pick<typeof Reservation.Type, "root" | "common">;

    const projectLocation = Effect.fn("IterationWorkspace.projectLocation")(function* (input: Key) {
      const place = yield* location(input);
      const root = yield* projectRoot(input.projectId);
      const relative = NodePath.relative(root, NodePath.dirname(place.folder));
      if (
        relative === "" ||
        (!NodePath.isAbsolute(relative) &&
          relative !== ".." &&
          !relative.startsWith(`..${NodePath.sep}`))
      )
        return yield* ownership;
      return { ...place, root, common: yield* commonDir(root) } satisfies CheckoutLocation;
    });
    const reservation = Effect.fn("IterationWorkspace.reservation")(function* (place: Location) {
      return yield* onDisk(async () => {
        const dir = await statIfPresent(place.folder);
        if (dir === null) return null;
        if (!dir.isDirectory()) throw new Error("Invalid worktree reservation.");
        const marker = await statIfPresent(place.marker);
        if (marker === null) {
          const entries = await NodeFSP.readdir(place.folder, { withFileTypes: true });
          if (
            entries.every(
              (entry) =>
                entry.isFile() && /^owner\.json\.next(?:-[a-f0-9-]{36})?$/u.test(entry.name),
            )
          )
            return null;
          throw new Error("Invalid worktree reservation.");
        }
        if (!marker.isFile() || marker.size > 16_384) throw new Error("Invalid worktree owner.");
        const saved = readReservation(await NodeFSP.readFile(place.marker, "utf8"));
        if (saved.base !== place.base) throw new Error("Worktree owner changed.");
        return saved;
      });
    });

    const publishReservation = (
      place: Location,
      owner: typeof Reservation.Type,
      replace: boolean,
    ) =>
      onDisk(async () => {
        const temporary = `${place.marker}.next-${NodeCrypto.randomUUID()}`;
        await NodeFSP.writeFile(temporary, stableStringify(owner), {
          mode: 0o600,
          flag: "wx",
          flush: true,
        });
        try {
          // First publication must fail if another attempt already owns the reservation.
          if (replace) await NodeFSP.rename(temporary, place.marker);
          else await NodeFSP.link(temporary, place.marker);
        } finally {
          await NodeFSP.unlink(temporary).catch((error: unknown) => {
            if (!missing(error)) throw error;
          });
        }
      });

    const ref = (place: Location) => `refs/heads/${place.branch}`;
    const refHead = Effect.fn("IterationWorkspace.refHead")(function* (place: CheckoutLocation) {
      const symbolic = yield* git(
        place.root,
        ["symbolic-ref", "--quiet", "--no-recurse", ref(place)],
        true,
      );
      if (symbolic.exitCode !== 1) return yield* ownership;
      const { exitCode, stdout } = yield* git(
        place.root,
        ["rev-parse", "--verify", "--quiet", ref(place)],
        true,
      );
      if (exitCode === 1) return null;
      const head = stdout.trim();
      if (exitCode !== 0 || !isGitRevision(head)) return yield* ownership;
      return head;
    });

    const ownedRevision = Effect.fn("IterationWorkspace.ownedRevision")(function* (
      place: CheckoutLocation,
      saved: typeof Reservation.Type,
      recipe?: Recipe,
    ) {
      const real = yield* onDisk(() => NodeFSP.realpath(place.path));
      if (real !== place.path || (yield* commonDir(place.path)) !== place.common)
        return yield* ownership;
      const revision = yield* verification.snapshot(place.path, recipe);
      const branch = (yield* git(place.path, [
        "symbolic-ref",
        "--quiet",
        "--no-recurse",
        "HEAD",
      ])).stdout.trim();
      if (
        revision === null ||
        (saved.identity !== undefined && revision.identity !== saved.identity) ||
        branch !== ref(place) ||
        (yield* refHead(place)) !== revision.head
      )
        return yield* ownership;
      return revision;
    });

    const worktrees = (place: CheckoutLocation) =>
      git(place.root, ["worktree", "list", "--porcelain", "-z"]).pipe(
        Effect.map(({ stdout }) => stdout.split("\0\0").map((entry) => entry.split("\0"))),
      );

    const recoverRevision = Effect.fn("IterationWorkspace.recoverRevision")(function* (
      place: CheckoutLocation,
      saved: typeof Reservation.Type,
    ) {
      const revision = yield* ownedRevision(place, saved);
      if (saved.identity !== undefined) return revision;
      // No agent could have been admitted before the identity was published.
      const registered = (yield* worktrees(place)).some(
        ([path, head, branch]) =>
          path === `worktree ${place.path}` &&
          head === `HEAD ${place.base}` &&
          branch === `branch ${ref(place)}`,
      );
      if (!registered || revision.head !== place.base) return yield* ownership;
      const status = yield* git(place.path, [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignored",
      ]);
      if (status.stdout !== "") return yield* ownership;
      return revision;
    });

    const prepare = Effect.fn("IterationWorkspace.prepare")((input: Key) =>
      withRunLock(
        input.runId,
        Effect.gen(function* () {
          const place = yield* projectLocation(input);
          let saved = yield* reservation(place);
          if (saved === null) {
            if ((yield* refHead(place)) !== null) return yield* ownership;
            saved = { root: place.root, common: place.common, base: place.base };
            yield* onDisk(async () => {
              await NodeFSP.mkdir(place.folder, { mode: 0o700 }).catch((error: unknown) => {
                if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
                  throw error;
              });
              if (!(await NodeFSP.lstat(place.folder)).isDirectory())
                throw new Error("Invalid worktree reservation.");
            });
            yield* publishReservation(place, saved, false);
          }
          if (saved.root !== place.root || saved.common !== place.common) return yield* ownership;
          const exists = yield* onDisk(() => statIfPresent(place.path));
          if (exists === null) {
            if (saved.identity !== undefined || (yield* refHead(place)) !== null)
              return yield* ownership;
            yield* driver
              .createWorktree(
                {
                  cwd: place.root,
                  refName: place.base,
                  newRefName: place.branch,
                  path: place.path,
                },
                { submodules: "none" },
              )
              .pipe(Effect.mapError(() => ownership));
          }
          const revision = yield* exists === null
            ? ownedRevision(place, saved)
            : recoverRevision(place, saved);
          if (revision.head !== place.base) return yield* stale;
          if (saved.identity === undefined) {
            yield* publishReservation(place, { ...saved, identity: revision.identity }, true);
          }
          return { path: place.path, branch: place.branch };
        }),
      ),
    );

    const checkout = Effect.fn("IterationWorkspace.checkout")(function* (
      input: Key,
      recipe?: Recipe,
    ) {
      const place = yield* projectLocation(input);
      const saved = yield* reservation(place);
      if (
        saved?.identity === undefined ||
        saved.root !== place.root ||
        saved.common !== place.common
      )
        return yield* ownership;
      return { place, saved, revision: yield* ownedRevision(place, saved, recipe) };
    });

    const treeOf = (place: Location) =>
      git(place.path, ["write-tree"]).pipe(
        Effect.flatMap(({ stdout }) => {
          const tree = stdout.trim();
          return isGitRevision(tree) ? Effect.succeed(tree) : Effect.fail(stale);
        }),
      );
    const inspectUnlocked = Effect.fn("IterationWorkspace.inspectUnlocked")(function* (
      input: Key,
      recipe?: Recipe,
    ) {
      const { place, revision } = yield* checkout(input, recipe);
      return { revision, tree: yield* treeOf(place) };
    });
    const inspect = Effect.fn("IterationWorkspace.inspect")((input: Key, recipe?: Recipe) =>
      withRunLock(input.runId, inspectUnlocked(input, recipe)),
    );

    const stage = Effect.fn("IterationWorkspace.stage")((input: Key, recipe?: Recipe) =>
      withRunLock(
        input.runId,
        Effect.gen(function* () {
          const { place, revision } = yield* checkout(input);
          if (revision.head !== place.base) return yield* stale;
          yield* git(place.path, ["add", "--all", "--", "."]);
          const unstaged = yield* git(
            place.path,
            ["diff", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--"],
            true,
          );
          const untracked = yield* git(place.path, [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
          ]);
          if (unstaged.exitCode !== 0 || untracked.stdout !== "") return yield* stale;
          const candidate = yield* inspectUnlocked(input, recipe);
          const baseTree = (yield* git(place.path, [
            "rev-parse",
            `${place.base}^{tree}`,
          ])).stdout.trim();
          const metadata = (yield* git(place.path, ["ls-files", "--stage", "-z"])).stdout;
          if (
            candidate.tree === baseTree ||
            metadata.split("\0").some((row) => row.startsWith("160000 "))
          )
            return yield* stale;
          return candidate;
        }),
      ),
    );

    const target = (input: Key) =>
      Effect.map(checkout(input), ({ place }) => ({ path: place.path, branch: place.branch }));

    const matchesCommit = (place: CheckoutLocation, head: string, input: KeepInput) =>
      git(place.root, ["show", "-s", "--format=%P%n%T%n%B", head]).pipe(
        Effect.map(
          ({ stdout }) =>
            stdout.trimEnd() ===
            `${place.base}\n${input.candidate.tree}\n${localCommitMessage(input.verificationId)}`,
        ),
      );

    const finalize = Effect.fn("IterationWorkspace.finalize")((input: KeepInput, recipe: Recipe) =>
      withRunLock(
        input.runId,
        Effect.gen(function* () {
          if (!isFingerprint(input.verificationId)) return yield* stale;
          const { place, revision } = yield* checkout(input, recipe);
          const message = localCommitMessage(input.verificationId);
          if (revision.head === place.base) {
            if (
              !isSameRevision(input.candidate.revision, revision) ||
              (yield* treeOf(place)) !== input.candidate.tree
            )
              return yield* stale;
            yield* git(place.path, ["commit", "--cleanup=verbatim", "-m", message]);
          }
          const final = yield* inspectUnlocked(input, recipe);
          const status = (yield* git(place.path, [
            "status",
            "--porcelain=v1",
            "--untracked-files=all",
          ])).stdout;
          if (
            !(yield* matchesCommit(place, final.revision.head, input)) ||
            final.tree !== input.candidate.tree ||
            final.revision.checkInputsFingerprint !==
              input.candidate.revision.checkInputsFingerprint ||
            status !== ""
          )
            return yield* stale;
          return final;
        }),
      ),
    );

    const rollback = Effect.fn("IterationWorkspace.rollback")((input: Key | KeepInput) =>
      withRunLock(
        input.runId,
        Effect.gen(function* () {
          const managed = yield* location(input);
          const saved = yield* reservation(managed);
          if (saved === null) return;
          const place = { ...managed, root: saved.root, common: saved.common };
          const real = yield* onDisk(() => NodeFSP.realpath(place.root));
          const top = (yield* git(real, ["rev-parse", "--show-toplevel"])).stdout.trimEnd();
          if (
            real !== place.root ||
            top !== place.root ||
            (yield* commonDir(real)) !== place.common
          )
            return yield* ownership;
          const head = yield* refHead(place);
          if (
            head !== null &&
            head !== place.base &&
            (!("candidate" in input) || !(yield* matchesCommit(place, head, input)))
          )
            return yield* ownership;
          if ((yield* onDisk(() => statIfPresent(place.path))) !== null) {
            yield* recoverRevision(place, saved);
            yield* driver
              .removeWorktree({
                cwd: place.root,
                path: place.path,
                force: saved.identity !== undefined,
              })
              .pipe(Effect.mapError(() => ownership));
          }
          if (head !== null) {
            if ((yield* worktrees(place)).some((entry) => entry.includes(`branch ${ref(place)}`)))
              return yield* ownership;
            if ((yield* refHead(place)) !== head) return yield* ownership;
            yield* git(place.root, ["update-ref", "--no-deref", "-d", ref(place), head]);
          }
        }),
      ),
    );

    return IterationWorkspace.of({ base, prepare, stage, inspect, finalize, rollback, target });
  }),
);
