// @effect-diagnostics nodeBuiltinImport:off -- effect-tsgo can truncate piped diagnostics on exit; pass private file descriptors instead.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

const bareDiagnostic = /^(error|warning|message|suggestion) (TS\d+):/u;
const locatedDiagnostic = /^.+?\(\d+,\d+\): (error|warning|message|suggestion) (TS\d+):/u;

const forwardDiagnostics = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  write: (line: string) => Effect.Effect<void>,
) =>
  source.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapEffect((line) => {
      const match = bareDiagnostic.exec(line) ?? locatedDiagnostic.exec(line);
      return match?.[1] === "suggestion" && match[2] === "TS377141"
        ? Effect.succeed(1)
        : Effect.as(write(line), 0);
    }),
    Stream.runSum,
  );

class TypecheckIoError extends Schema.TaggedError<
  TypecheckIoError,
  { readonly brand: unique symbol }
>()("TypecheckIoError", { operation: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Server typecheck could not ${this.operation}.`;
  }
}

const openLog = (path: string) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.open(path, "wx", 0o600),
      catch: (cause) => new TypecheckIoError({ operation: "open a diagnostic log", cause }),
    }),
    (file) => Effect.promise(() => file.close()),
  );

const typecheck = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const args = yield* HostProcess.Arguments;
  const compiler = yield* path.fromFileUrl(
    new URL("./dist/effect-tsgo.cjs", import.meta.resolve("@effect/tsgo/package.json")),
  );
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-typecheck-output-" });
  const stdoutPath = path.join(directory, "stdout");
  const stderrPath = path.join(directory, "stderr");
  const stdout = yield* openLog(stdoutPath);
  const stderr = yield* openLog(stderrPath);
  const code = yield* Effect.tryPromise({
    try: (signal) =>
      new Promise<number>((resolve, reject) => {
        // The compiler parses its flags; no shell or platform-specific shim is needed.
        const child = NodeChildProcess.spawn(
          node,
          [compiler, "tsrs", "--noEmit", "--pretty", "false", ...args.slice(2)],
          { signal, stdio: ["ignore", stdout.fd, stderr.fd] },
        );
        child.once("error", reject);
        child.once("close", (exitCode, exitSignal) => {
          if (exitCode === null)
            reject(new Error(`Typecheck terminated (${exitSignal ?? "unknown"}).`));
          else resolve(exitCode);
        });
      }),
    catch: (cause) => new TypecheckIoError({ operation: "run the compiler", cause }),
  });

  const stdoutHidden = yield* forwardDiagnostics(fs.stream(stdoutPath), Console.log);
  const stderrHidden = yield* forwardDiagnostics(fs.stream(stderrPath), Console.error);
  const hidden = stdoutHidden + stderrHidden;
  if (hidden > 0) {
    yield* Console.log(`${hidden} TS377141 suggestion${hidden === 1 ? "" : "s"} hidden.`);
  }
  if (code !== 0) process.exitCode = code;
}).pipe(Effect.scoped);

if (import.meta.main) {
  typecheck.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
