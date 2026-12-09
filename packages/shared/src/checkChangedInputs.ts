import * as Effect from "effect/Effect";

export const installCheckInputs = ["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"];

// Ignored files that checks read: generated sources, declarations, and env files.
const checkInput = /(^|\/)\.(generated|astro)\/|\.d\.ts$|(^|\/)\.env[^/]*$/;
const skippedIgnoredPath = /^(?:\.t3|\.repos)\/|(^|\/)node_modules\//;

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChangedInputs.ignoredCheckInputs")(function* <
  E,
  R,
>(git: (args: readonly string[]) => Effect.Effect<string, E, R>) {
  const list = (args: ReadonlyArray<string>) =>
    git(["ls-files", "-z", ...args]).pipe(
      Effect.map((stdout) => stdout.split("\0").filter(Boolean)),
    );
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])].sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") &&
      !skippedIgnoredPath.test(entry) &&
      !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    for (const file of yield* list([...ignored, "--", ":(literal).git/", ...batch])) {
      files.push(file);
    }
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter(
      (file) => !skippedIgnoredPath.test(file) && (file.endsWith("/") || checkInput.test(file)),
    )
    .sort();
});
