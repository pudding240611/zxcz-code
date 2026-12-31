import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const environmentFor = (
  path: Path.Path,
  input: { home: string; baseDir: string; platform?: NodeJS.Platform; isPackaged?: boolean },
) =>
  DesktopEnvironment.DesktopEnvironment.of({
    path,
    platform: input.platform ?? "linux",
    isPackaged: input.isPackaged ?? true,
    homeDirectory: input.home,
    baseDir: input.baseDir,
    stateDir: path.join(input.baseDir, "userdata"),
    desktopSettingsPath: path.join(input.baseDir, "userdata", "desktop-settings.json"),
    serverRoot: "/opt/zxcz Code/resources/app.asar",
    appImagePath: Option.none(),
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

const commandIn = (
  input: {
    home: string;
    baseDir?: string;
    platform?: NodeJS.Platform;
    isPackaged?: boolean;
    env?: NodeJS.ProcessEnv;
  },
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = input.baseDir ?? path.join(input.home, ".t3");
    yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
    const make = DesktopCliCommand.make.pipe(
      Effect.provideService(
        DesktopEnvironment.DesktopEnvironment,
        environmentFor(path, { ...input, baseDir }),
      ),
      Effect.provideService(HostProcess.Environment, input.env ?? { PATH: "", SHELL: "/bin/zsh" }),
    );
    return yield* spawner
      ? make.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
      : make;
  });

/** `inherited` stands in for the app's own environment, which `extendEnv` passes on. */
const fakePowerShell = (
  initial: string,
  inherited: Record<string, string> = {},
  options?: {
    readonly machinePath?: string;
    readonly machineVars?: Record<string, string>;
    readonly userVars?: Record<string, string>;
    readonly userPathKind?: "ExpandString" | "String" | "Invalid";
  },
) => {
  const registry = {
    path: initial,
    hasPath: true,
    machinePath: options?.machinePath ?? "",
    machineVars: { ...options?.machineVars },
    userVars: { ...options?.userVars },
    userPathKind:
      options?.userPathKind ?? ("ExpandString" as "ExpandString" | "String" | "Invalid"),
    failReads: false,
    failEffective: false,
    corruptRawBytes: false,
    onBeforeWrite: undefined as undefined | (() => void),
    onAfterCompareBeforeCommit: undefined as undefined | (() => void),
    writes: 0,
  };
  const builtinNames = new Set([
    "systemdrive",
    "systemroot",
    "windir",
    "programfiles",
    "programfiles(x86)",
    "programw6432",
    "commonprogramfiles",
    "commonprogramfiles(x86)",
    "commonprogramw6432",
    "allusersprofile",
    "programdata",
    "public",
    "userprofile",
    "homedrive",
    "homepath",
    "appdata",
    "localappdata",
    "username",
    "userdomain",
    "computername",
  ]);
  const expandWith = (text: string, vars: Record<string, string>) =>
    text.replace(/%([^%]+)%/g, (whole, name: string) => {
      const hit = Object.entries(vars).find(([k]) => k.toLowerCase() === name.toLowerCase());
      return hit?.[1] ?? whole;
    });
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { args, options: cmdOptions } = command as unknown as {
        readonly args?: ReadonlyArray<string>;
        readonly options: { readonly env?: Record<string, string>; readonly extendEnv?: boolean };
      };
      for (const arg of args ?? []) {
        if (arg.includes("\0")) {
          throw new TypeError("ERR_INVALID_ARG_VALUE: PowerShell arg contains NUL byte");
        }
      }
      const env = { ...(cmdOptions.extendEnv ? inherited : {}), ...cmdOptions.env };
      let exitCode = 0;
      let stdout = "";
      if (registry.hasPath && (registry.userPathKind === "Invalid" || registry.corruptRawBytes)) {
        exitCode = 13;
      } else if (env.ZXCZ_SET === "1") {
        registry.onBeforeWrite?.();
        const currentKind = registry.hasPath ? registry.userPathKind : "Missing";
        const currentRaw = registry.hasPath ? registry.path : "";
        if (
          env.ZXCZ_EXPECT_CHECK === "1" &&
          (currentRaw !== (env.ZXCZ_EXPECT_RAW ?? "") ||
            currentKind !== (env.ZXCZ_EXPECT_KIND ?? ""))
        ) {
          exitCode = 42;
        } else {
          const snapBeforeCommit = {
            path: registry.path,
            hasPath: registry.hasPath,
            kind: registry.userPathKind,
          };
          registry.onAfterCompareBeforeCommit?.();
          if (
            registry.path !== snapBeforeCommit.path ||
            registry.hasPath !== snapBeforeCommit.hasPath ||
            registry.userPathKind !== snapBeforeCommit.kind
          ) {
            // Simulate KTM CommitTransaction returning ERROR_TRANSACTIONAL_CONFLICT (6800..6850).
            exitCode = 42;
          } else {
            registry.hasPath = true;
            registry.path = env.ZXCZ_PATH ?? "";
            if (env.ZXCZ_WRITE_KIND === "String" || env.ZXCZ_WRITE_KIND === "ExpandString") {
              registry.userPathKind = env.ZXCZ_WRITE_KIND;
            }
            registry.writes += 1;
          }
        }
      } else if (registry.failReads || (env.ZXCZ_SCOPE === "effective" && registry.failEffective)) {
        exitCode = 1;
      } else if (env.ZXCZ_SCOPE === "effective") {
        const builtinVars = Object.fromEntries(
          Object.entries(inherited).filter(([k]) => builtinNames.has(k.toLowerCase())),
        );
        const vars = { ...builtinVars, ...registry.machineVars, ...registry.userVars };
        const mExpanded = expandWith(registry.machinePath, vars);
        const uRaw =
          env.ZXCZ_HAS_CANDIDATE === "1"
            ? (env.ZXCZ_CANDIDATE_PATH ?? "")
            : registry.hasPath
              ? registry.path
              : "";
        const uKind =
          env.ZXCZ_HAS_CANDIDATE === "1" && env.ZXCZ_CANDIDATE_KIND
            ? env.ZXCZ_CANDIDATE_KIND
            : registry.hasPath
              ? registry.userPathKind
              : "ExpandString";
        const uExpanded = uKind === "String" ? uRaw : expandWith(uRaw, vars);
        stdout = Buffer.from(`${mExpanded};${uExpanded}`, "utf8").toString("base64");
      } else if (env.ZXCZ_SCOPE === "user-snapshot") {
        const snap = {
          kind: registry.hasPath ? registry.userPathKind : "Missing",
          raw: registry.hasPath ? registry.path : "",
        };
        stdout = Buffer.from(JSON.stringify(snap), "utf8").toString("base64");
      } else {
        stdout = Buffer.from(registry.hasPath ? registry.path : "", "utf8").toString("base64");
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { registry, spawner };
};

it.layer(NodeServices.layer)("DesktopCliCommand", (it) => {
  it.effect("links the launcher onto PATH and removes only that link", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const link = path.join(home, ".local", "bin", "zxcz");

      expect(yield* command.state).toEqual({
        supported: true,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      });
      yield* command.installOnFirstLaunch;
      expect((yield* command.state).installedPath).toBe(link);
      const installed = yield* command.install;
      expect(installed.installedPath).toBe(link);
      expect(installed.launcherPath).toBe(path.join(home, ".t3", "bin", "zxcz"));
      expect(installed.pathSetup).toEqual({ file: "~/.zshrc", added: false });
      expect(yield* fs.readLink(link)).toBe(path.join(home, ".t3", "bin", "zxcz"));
      expect((yield* command.install).installedPath).toBe(link);

      // Add to PATH appends one line, once, and keeps a final line with no newline intact.
      const zshrc = path.join(home, ".zshrc");
      yield* fs.writeFileString(zshrc, "# mine");
      // A folder already on PATH needs nothing.
      env.PATH = path.join(home, ".local", "bin");
      yield* command.addToPath;
      expect(yield* fs.readFileString(zshrc)).toBe("# mine");
      env.PATH = "";
      yield* Effect.all([command.addToPath, command.addToPath], { concurrency: "unbounded" });
      expect((yield* command.addToPath).pathSetup).toEqual({ file: "~/.zshrc", added: true });
      expect(yield* fs.readFileString(zshrc)).toBe(
        '# mine\n# Added by zxcz Code\nexport PATH="$PATH:$HOME/.local/bin"\n',
      );

      expect((yield* command.uninstall).installedPath).toBeNull();
      expect(yield* fs.exists(link)).toBe(false);
      expect(yield* fs.exists(path.join(home, ".t3", "bin", "zxcz"))).toBe(true);
      // Removed stays removed: first launch never installs again.
      yield* command.installOnFirstLaunch;
      expect(yield* fs.exists(link)).toBe(false);

      // Also when first launch was put off (no shell PATH yet) and the user removed it meanwhile.
      const laterHome = yield* fs.makeTempDirectoryScoped();
      const later = yield* commandIn({ home: laterHome, env });
      yield* later.install;
      yield* later.uninstall;
      yield* later.installOnFirstLaunch;
      expect(yield* fs.exists(path.join(laterHome, ".local", "bin", "zxcz"))).toBe(false);

      // An app that ran before left its settings or launcher. Its user may have removed t3 or
      // chosen another, so first launch leaves it to Settings, where Install still works.
      for (const left of ["userdata/desktop-settings.json", "bin/t3"]) {
        const upgradedHome = yield* fs.makeTempDirectoryScoped();
        const leftFile = path.join(upgradedHome, ".t3", left);
        yield* fs.makeDirectory(path.dirname(leftFile), { recursive: true });
        yield* fs.writeFileString(leftFile, `#!/bin/sh\n# ${DesktopCliShim.MARKER}\n`);
        const upgraded = yield* commandIn({ home: upgradedHome, env });
        yield* upgraded.installOnFirstLaunch;
        const upgradedLink = path.join(upgradedHome, ".local", "bin", "zxcz");
        expect(yield* fs.exists(upgradedLink)).toBe(false);
        expect((yield* upgraded.install).installedPath).toBe(upgradedLink);
      }
    }),
  );

  it.effect("never replaces or removes a t3 it did not create", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const theirs = path.join(home, ".local", "bin", "zxcz");
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.writeFileString(theirs, "npm's t3\n");
      yield* fs.makeDirectory(path.join(home, "bin"), { recursive: true });
      yield* fs.symlink(path.join(home, "gone"), path.join(home, "bin", "zxcz"));

      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("Another zxcz command is already in");
      yield* command.uninstall;
      expect(yield* fs.readFileString(theirs)).toBe("npm's t3\n");
      expect(yield* fs.readLink(path.join(home, "bin", "zxcz"))).toBe(path.join(home, "gone"));

      // A fresh install beside someone else's t3 (even off PATH or a dangling link) adds no second
      // t3 in ~/bin.
      for (const dangling of [false, true]) {
        const besideHome = yield* fs.makeTempDirectoryScoped();
        const other = path.join(besideHome, ".local", "bin", "zxcz");
        yield* fs.makeDirectory(path.dirname(other), { recursive: true });
        yield* dangling
          ? fs.symlink(path.join(besideHome, "gone"), other)
          : fs.writeFileString(other, "npm's t3\n");
        yield* (yield* commandIn({ home: besideHome })).installOnFirstLaunch;
        expect(yield* fs.exists(path.join(besideHome, "bin", "zxcz"))).toBe(false);
      }

      const launcher = path.join(home, ".t3", "bin", "zxcz");
      yield* fs.writeFileString(launcher, "npm's t3\n");
      env.PATH = path.dirname(launcher);
      expect(yield* command.state).toMatchObject({ onPath: false, shadowedBy: launcher });
      expect((yield* Effect.flip(command.install)).message).toContain("Could not set up");
      yield* command.uninstall;
      expect(yield* fs.readFileString(launcher)).toBe("npm's t3\n");
    }),
  );

  it.effect("finds and removes a link left by a previous T3 home", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const before = yield* commandIn({ home, baseDir: path.join(home, "old-t3"), env });
      const link = (yield* before.install).installedPath;

      const after = yield* commandIn({ home, baseDir: path.join(home, "new-t3"), env });
      // A first launch leaves another home's command alone; only Install takes it over.
      yield* after.installOnFirstLaunch;
      expect(yield* fs.readLink(link!)).toBe(path.join(home, "old-t3", "bin", "zxcz"));
      // On PATH, it runs the other home's launcher. Settings offers Install (not Remove, and not
      // "another t3 runs first"), which updates that link in place.
      env.PATH = path.dirname(link!);
      expect(yield* after.state).toMatchObject({ installedPath: null, onPath: false });
      expect((yield* after.state).shadowedBy).toBeUndefined();
      env.PATH = "";
      // Off PATH, Add to PATH would expose the other home's command, not this one.
      expect((yield* after.state).pathSetup).toBeUndefined();
      yield* Effect.flip(after.addToPath);
      expect(yield* fs.exists(path.join(home, ".zshrc"))).toBe(false);
      // Behind another t3 the install fails, and the old link still works.
      const shadow = path.join(home, "shadow");
      yield* fs.makeDirectory(shadow);
      yield* fs.writeFileString(path.join(shadow, "zxcz"), "#!/bin/sh\n", { mode: 0o755 });
      env.PATH = shadow;
      yield* Effect.flip(after.install);
      expect(yield* fs.readLink(link!)).toBe(path.join(home, "old-t3", "bin", "zxcz"));
      // Install takes it over, also with its folder first on PATH.
      env.PATH = path.dirname(link!);
      expect((yield* after.install).installedPath).toBe(link);
      expect(yield* fs.readLink(link!)).toBe(path.join(home, "new-t3", "bin", "zxcz"));
      env.PATH = "";
      yield* after.uninstall;
      expect(yield* fs.exists(path.join(home, ".local", "bin", "zxcz"))).toBe(false);
      expect(yield* fs.exists(path.join(home, "bin", "zxcz"))).toBe(false);

      // A folder already on PATH wins, even written with a trailing slash.
      env.PATH = `${path.join(home, "bin")}/`;
      expect((yield* after.install).installedPath).toBe(path.join(home, "bin", "zxcz"));

      // An old link of ours is updated where it is, not moved to a folder that may be off PATH.
      yield* fs.writeFileString(path.join(home, "bin", "zxcz.staging"), "mine");
      yield* fs.remove(path.join(home, "bin", "zxcz"));
      yield* fs.symlink(path.join(home, "old-t3", "bin", "zxcz"), path.join(home, "bin", "zxcz"));
      env.PATH = "";
      expect((yield* after.install).installedPath).toBe(path.join(home, "bin", "zxcz"));
      expect(yield* fs.readLink(path.join(home, "bin", "zxcz"))).toBe(
        path.join(home, "new-t3", "bin", "zxcz"),
      );
      expect(yield* fs.exists(path.join(home, ".local", "bin", "zxcz"))).toBe(false);
      expect(yield* fs.readFileString(path.join(home, "bin", "zxcz.staging"))).toBe("mine");
    }),
  );

  it.effect("refuses to install behind another t3 that runs first", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const shadow = path.join(home, "shadow");
      yield* fs.makeDirectory(shadow);
      yield* fs.writeFileString(path.join(shadow, "zxcz"), "#!/bin/sh\n", { mode: 0o755 });
      env.PATH = [shadow, `${path.join(home, ".local", "bin")}/`].join(":");

      const command = yield* commandIn({ home, env });
      const theirs = path.join(shadow, "zxcz");
      expect((yield* command.state).shadowedBy).toBe(theirs);
      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain(theirs);
      yield* command.installOnFirstLaunch;
      expect(yield* fs.exists(path.join(home, ".local", "bin", "zxcz"))).toBe(false);
      expect(yield* fs.readFileString(theirs)).toBe("#!/bin/sh\n");

      // Its folder is already on PATH behind theirs; adding it again would change which t3 runs.
      yield* fs.makeDirectory(path.join(home, ".local", "bin"), { recursive: true });
      yield* fs.symlink(
        path.join(home, ".t3", "bin", "zxcz"),
        path.join(home, ".local", "bin", "zxcz"),
      );
      const behind = yield* command.state;
      expect(behind.installedPath).toBe(path.join(home, ".local", "bin", "zxcz"));
      expect(behind.pathSetup).toBeUndefined();
      // Off PATH behind theirs, adding the folder would still put ours first.
      env.PATH = shadow;
      expect((yield* command.state).pathSetup).toBeUndefined();
      yield* Effect.flip(command.addToPath);
      expect(yield* fs.exists(path.join(home, ".zshrc"))).toBe(false);
      env.PATH = [shadow, `${path.join(home, ".local", "bin")}/`].join(":");
      yield* fs.remove(path.join(home, ".local", "bin", "zxcz"));

      // A first-launch install that failed is not retried behind the user's back.
      yield* fs.remove(theirs);
      yield* command.installOnFirstLaunch;
      expect(yield* fs.exists(path.join(home, ".local", "bin", "zxcz"))).toBe(false);
      const installed = yield* command.install;
      expect(installed).toMatchObject({
        onPath: true,
        installedPath: path.join(home, ".local", "bin", "zxcz"),
      });
      expect(installed.shadowedBy).toBeUndefined();
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "skips a t3 directory or a file this user cannot execute",
    () =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const folder = path.join(home, "folder");
        const plain = path.join(home, "plain");
        const shadow = path.join(home, "shadow");
        yield* fs.makeDirectory(path.join(folder, "t3"), { recursive: true });
        yield* fs.makeDirectory(plain);
        yield* fs.writeFileString(path.join(plain, "t3"), "notes\n");
        // Root can execute mode 0o601; other users must honor the owner permissions.
        yield* fs.chmod(path.join(plain, "t3"), process.getuid?.() === 0 ? 0o600 : 0o601);
        yield* fs.makeDirectory(shadow);
        yield* fs.writeFileString(path.join(shadow, "zxcz"), "#!/bin/sh\n", { mode: 0o755 });
        env.PATH = [folder, plain, shadow, path.join(home, ".local", "bin")].join(":");

        const command = yield* commandIn({ home, env });
        expect((yield* command.state).shadowedBy).toBe(path.join(shadow, "zxcz"));

        const error = yield* Effect.flip(command.install);
        expect(error.message).toContain(path.join(shadow, "zxcz"));

        yield* fs.remove(shadow, { recursive: true });
        expect(yield* command.install).toMatchObject({
          onPath: true,
          installedPath: path.join(home, ".local", "bin", "zxcz"),
        });
      }),
  );

  it.effect("does not treat its own launcher as another t3 when its folder is first on PATH", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const launcher = path.join(home, ".t3", "bin", "zxcz");
      env.PATH = [path.dirname(launcher), path.join(home, ".local", "bin")].join(":");

      const command = yield* commandIn({ home, env });
      const installed = yield* command.install;

      expect(yield* fs.exists(launcher)).toBe(true);
      expect(installed).toMatchObject({
        onPath: true,
        installedPath: path.join(home, ".local", "bin", "zxcz"),
      });
      expect(installed.shadowedBy).toBeUndefined();
      expect(yield* command.state).toEqual(installed);

      const removed = yield* command.uninstall;
      expect(removed.installedPath).toBeNull();
      expect(removed.onPath).toBe(true);
      expect(yield* command.state).toEqual(removed);
      expect(yield* fs.exists(installed.installedPath!)).toBe(false);
      expect(yield* fs.exists(launcher)).toBe(true);
    }),
  );

  it.effect("leaves the Windows PATH alone when it cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const userPath = "C:\\Users\\Me\\npm;%USERPROFILE%\\tools";
      const { registry, spawner } = fakePowerShell(userPath);
      const command = yield* commandIn({ home, platform: "win32" }, spawner);

      registry.failReads = true;
      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("left unchanged");
      expect(registry).toMatchObject({ path: userPath, writes: 0 });

      registry.failReads = false;
      const launcherDir = DesktopCliShim.launcherPath(
        environmentFor(yield* Path.Path, { home, baseDir: `${home}/.t3`, platform: "win32" }),
      ).replace(/[\\/]zxcz\.cmd$/, "");
      yield* command.install;
      expect(registry.path).toBe(`${userPath};${launcherDir}`);
      yield* command.uninstall;
      expect(registry.path).toBe(userPath);

      // A `;` in the folder would split it into two PATH entries, so nothing is written.
      const split = fakePowerShell(userPath);
      const semicolon = yield* commandIn(
        { home, baseDir: `${home}\\T3;Home`, platform: "win32" },
        split.spawner,
      );
      expect((yield* Effect.flip(semicolon.install)).message).toContain('has a ";"');
      expect(split.registry).toMatchObject({ path: userPath, writes: 0 });

      // An inherited T3_SET=1 never turns a read into a write of the whole PATH.
      const inherited = fakePowerShell(userPath, { T3_SET: "1", T3_PATH: "C:\\other" });
      const reader = yield* commandIn({ home, platform: "win32" }, inherited.spawner);
      yield* reader.install;
      expect(inherited.registry).toMatchObject({ path: `${userPath};${launcherDir}`, writes: 1 });
    }),
  );

  it.effect("does not claim or remove a Windows PATH entry the user added", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const launcherDir = path.dirname(
        DesktopCliShim.launcherPath(
          environmentFor(path, { home, baseDir: path.join(home, ".t3"), platform: "win32" }),
        ),
      );
      const userPath = `C:\\Tools;${launcherDir}`;
      const { registry, spawner } = fakePowerShell(userPath);
      const command = yield* commandIn({ home, platform: "win32" }, spawner);

      expect((yield* command.state).installedPath).toBeNull();
      yield* command.uninstall;
      expect(registry.path).toBe(userPath);

      // A fresh install beside a standalone t3.cmd (from `t3 install`), even off PATH, leaves
      // PATH alone.
      const besideHome = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(besideHome, ".local", "bin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(besideHome, ".local", "bin", "zxcz.cmd"),
        "@echo off\r\n",
      );
      const beside = fakePowerShell("C:\\Tools");
      yield* (yield* commandIn({ home: besideHome, platform: "win32" }, beside.spawner))
        .installOnFirstLaunch;
      expect(beside.registry).toMatchObject({ path: "C:\\Tools", writes: 0 });
    }),
  );

  it.effect("migrates a legacy T3 Code t3 shim and symlink while preserving t3 compatibility", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-cli-legacy-" });
      const binDir = path.join(home, ".local", "bin");
      const legacyLauncher = path.join(home, ".t3", "bin", "t3");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(legacyLauncher), { recursive: true });
      yield* fs.writeFileString(
        legacyLauncher,
        `#!/bin/sh\n# ${DesktopCliShim.LEGACY_MARKERS[1]}\n`,
        { mode: 0o755 },
      );
      yield* fs.symlink(legacyLauncher, path.join(binDir, "t3"));

      const command = yield* commandIn({ home, env: { PATH: binDir } });
      const installed = yield* command.install;
      expect(installed.installedPath).toBe(path.join(binDir, "zxcz"));
      expect(yield* fs.readLink(path.join(binDir, "zxcz"))).toBe(
        path.join(home, ".t3", "bin", "zxcz"),
      );
      // Legacy `t3` compatibility symlink is updated in place to the new launcher.
      expect(yield* fs.readLink(path.join(binDir, "t3"))).toBe(
        path.join(home, ".t3", "bin", "zxcz"),
      );
      // Uninstalling removes both `zxcz` and our compatibility `t3` symlink.
      yield* command.uninstall;
      expect(yield* fs.exists(path.join(binDir, "zxcz"))).toBe(false);
      expect(yield* fs.exists(path.join(binDir, "t3"))).toBe(false);
    }),
  );

  it.effect("does not overwrite or remove another home's t3 compatibility symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-cli-cross-home-" });
      const binDir = path.join(home, ".local", "bin");
      const otherHomeLauncher = path.join(home, "other-home", "bin", "t3");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(otherHomeLauncher), { recursive: true });
      yield* fs.writeFileString(
        otherHomeLauncher,
        `#!/bin/sh\n# ${DesktopCliShim.LEGACY_MARKERS[0]}\n`,
        { mode: 0o755 },
      );
      yield* fs.symlink(otherHomeLauncher, path.join(binDir, "t3"));

      const command = yield* commandIn({
        home,
        baseDir: path.join(home, "this-home"),
        env: { PATH: binDir },
      });
      yield* command.install;
      expect(yield* fs.readLink(path.join(binDir, "zxcz"))).toBe(
        path.join(home, "this-home", "bin", "zxcz"),
      );
      // Another home's `t3` symlink is preserved untouched.
      expect(yield* fs.readLink(path.join(binDir, "t3"))).toBe(otherHomeLauncher);

      yield* command.uninstall;
      expect(yield* fs.exists(path.join(binDir, "zxcz"))).toBe(false);
      expect(yield* fs.readLink(path.join(binDir, "t3"))).toBe(otherHomeLauncher);
    }),
  );

  it.effect(
    "reports Windows PATH shadowing when a third-party zxcz binary precedes binDirectory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-cli-win-shadow-" });
        const shadowDir = path.join(home, "third-party-bin");
        const shadowBinary = path.join(shadowDir, "zxcz.exe");
        yield* fs.makeDirectory(shadowDir, { recursive: true });
        yield* fs.writeFileString(shadowBinary, "foreign");

        const { spawner } = fakePowerShell(shadowDir);
        const command = yield* commandIn(
          { home, platform: "win32", env: { Path: shadowDir } },
          spawner,
        );
        const current = yield* command.state;
        expect(current.onPath).toBe(false);
        expect(current.shadowedBy).toBe(shadowBinary);

        const error = yield* Effect.flip(command.install);
        expect(error.message).toContain(shadowBinary);
      }),
  );

  it.effect(
    "does not overwrite or remove an active ~/.t3 t3 symlink when ~/.zxcz and ~/.t3 coexist",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-cli-coexist-" });
        const binDir = path.join(home, ".local", "bin");
        const legacyDefaultLauncher = path.join(home, ".t3", "bin", "t3");
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.makeDirectory(path.dirname(legacyDefaultLauncher), { recursive: true });
        yield* fs.writeFileString(
          legacyDefaultLauncher,
          `#!/bin/sh\n# ${DesktopCliShim.LEGACY_MARKERS[1]}\n`,
          { mode: 0o755 },
        );
        yield* fs.symlink(legacyDefaultLauncher, path.join(binDir, "t3"));

        const command = yield* commandIn({
          home,
          baseDir: path.join(home, ".zxcz"),
          env: { PATH: binDir },
        });
        yield* command.install;
        expect(yield* fs.readLink(path.join(binDir, "zxcz"))).toBe(
          path.join(home, ".zxcz", "bin", "zxcz"),
        );
        expect(yield* fs.readLink(path.join(binDir, "t3"))).toBe(legacyDefaultLauncher);

        yield* command.uninstall;
        expect(yield* fs.exists(path.join(binDir, "zxcz"))).toBe(false);
        expect(yield* fs.readLink(path.join(binDir, "t3"))).toBe(legacyDefaultLauncher);
      }),
  );

  it.effect(
    "expands %VAR%, honors registry PATH order, and detects same-dir zxcz.exe shadowing on Windows",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-cli-win-edge-" });
        const localAppData = path.join(home, "AppData", "Local");
        const expandedDir = path.join(localAppData, "Tools");
        const binDir = path.join(home, ".t3", "bin");
        yield* fs.makeDirectory(expandedDir, { recursive: true });
        yield* fs.makeDirectory(binDir, { recursive: true });
        const shadowExe = path.join(expandedDir, "zxcz.exe");
        yield* fs.writeFileString(shadowExe, "foreign");

        // Registry places %LOCALAPPDATA%\Tools before binDir even though stale process Path has binDir first.
        const registryPath = `%LOCALAPPDATA%${path.sep}Tools;${binDir}`;
        const { spawner } = fakePowerShell(registryPath, { LOCALAPPDATA: localAppData });
        const command = yield* commandIn(
          {
            home,
            platform: "win32",
            env: {
              LOCALAPPDATA: localAppData,
              Path: `${binDir};${expandedDir}`,
            },
          },
          spawner,
        );
        const stateWithEnv = yield* command.state;
        expect(stateWithEnv.onPath).toBe(false);
        expect(stateWithEnv.shadowedBy).toBe(shadowExe);

        // Same-directory zxcz.exe takes precedence over our zxcz.cmd under PATHEXT.
        yield* fs.remove(shadowExe);
        const sameDirExe = path.join(binDir, "zxcz.exe");
        yield* fs.writeFileString(sameDirExe, "foreign-same-dir");
        const sameDirCmd = yield* commandIn(
          { home, platform: "win32", env: { LOCALAPPDATA: localAppData } },
          fakePowerShell(binDir).spawner,
        );
        const sameDirState = yield* sameDirCmd.state;
        expect(sameDirState.onPath).toBe(false);
        expect(sameDirState.shadowedBy).toBe(sameDirExe);
      }),
  );

  it.effect(
    "ignores stale process env.Path, expands multi-dir %VAR%, and blocks first install when binDir has zxcz.exe",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-cli-win-reg-" });
        const dirA = path.join(home, "dirA");
        const dirB = path.join(home, "dirB");
        const binDir = path.join(home, ".t3", "bin");
        yield* fs.makeDirectory(dirA, { recursive: true });
        yield* fs.makeDirectory(dirB, { recursive: true });
        yield* fs.makeDirectory(binDir, { recursive: true });

        // 1. Stale process Path still contains dirA/zxcz.exe, but user registry removed it.
        const staleExe = path.join(dirA, "zxcz.exe");
        yield* fs.writeFileString(staleExe, "stale");
        const cleanReg = fakePowerShell(binDir);
        const cleanCmd = yield* commandIn(
          { home, platform: "win32", env: { Path: `${dirA};${binDir}` } },
          cleanReg.spawner,
        );
        expect((yield* cleanCmd.state).shadowedBy).toBeUndefined();

        // 2. Single %TOOLS% expanding to "dirA;dirB" (from live registry userVars) finds dirB/zxcz.exe.
        yield* fs.remove(staleExe);
        const multiDirExe = path.join(dirB, "zxcz.exe");
        yield* fs.writeFileString(multiDirExe, "multi-dir");
        const multiCmd = yield* commandIn(
          { home, platform: "win32", env: { TOOLS: dirA } },
          fakePowerShell(
            `%TOOLS%;${binDir}`,
            { TOOLS: dirA },
            { userVars: { TOOLS: `${dirA};${dirB}` } },
          ).spawner,
        );
        expect((yield* multiCmd.state).shadowedBy).toBe(multiDirExe);

        // 3. First install before binDir is on registry PATH rejects when binDir already has zxcz.exe.
        const sameDirExe = path.join(binDir, "zxcz.exe");
        yield* fs.writeFileString(sameDirExe, "same-dir-foreign");
        const firstInstallReg = fakePowerShell("C:\\Tools");
        const firstInstallCmd = yield* commandIn(
          { home, platform: "win32", env: {} },
          firstInstallReg.spawner,
        );
        const err = yield* Effect.flip(firstInstallCmd.install);
        expect(err.message).toContain(sameDirExe);
        expect(firstInstallReg.registry.writes).toBe(0);

        // 4. Inherited ZXCZ_SCOPE=machine never overwrites User PATH with Machine PATH; effective read errors fail install.
        yield* fs.remove(sameDirExe);
        const scopeReg = fakePowerShell(
          "C:\\UserTools",
          { ZXCZ_SCOPE: "machine" },
          { machinePath: "C:\\Windows\\System32" },
        );
        const scopeCmd = yield* commandIn({ home, platform: "win32", env: {} }, scopeReg.spawner);
        yield* scopeCmd.install;
        expect(scopeReg.registry.path).toBe(`C:\\UserTools;${binDir}`);

        const failEffReg = fakePowerShell("C:\\UserTools");
        failEffReg.registry.failEffective = true;
        const failEffCmd = yield* commandIn(
          { home, platform: "win32", env: {} },
          failEffReg.spawner,
        );
        const failEffErr = yield* Effect.flip(failEffCmd.install);
        expect(failEffErr.message).toContain("Could not read your Windows PATH.");
        expect(failEffReg.registry.writes).toBe(0);

        // 5. binDirectory containing %EXPANDME% under REG_EXPAND_SZ fails install instead of writing a broken entry.
        const pctBaseDir = path.join(home, "%EXPANDME%");
        const pctReg = fakePowerShell(
          "C:\\UserTools",
          {},
          { userVars: { EXPANDME: "redirected" } },
        );
        const pctCmd = yield* commandIn(
          { home, baseDir: pctBaseDir, platform: "win32", env: {} },
          pctReg.spawner,
        );
        const pctErr = yield* Effect.flip(pctCmd.install);
        expect(pctErr.message).toContain("expands to another folder");
        expect(pctReg.registry.writes).toBe(0);

        // 6. Deleted user var (TOOLS only in stale process env, absent from registry) is NOT expanded.
        const deletedVarReg = fakePowerShell(`%TOOLS%;${binDir}`, { TOOLS: dirB });
        const deletedVarCmd = yield* commandIn(
          { home, platform: "win32", env: { TOOLS: dirB } },
          deletedVarReg.spawner,
        );
        expect((yield* deletedVarCmd.state).shadowedBy).toBeUndefined();

        // 7. Concurrent registry mutation between precheck and write triggers CAS conflict and retries/aborts cleanly.
        const casReg = fakePowerShell("C:\\UserTools");
        casReg.registry.onBeforeWrite = () => {
          casReg.registry.path = `${dirB};C:\\UserTools`;
        };
        const casCmd = yield* commandIn({ home, platform: "win32", env: {} }, casReg.spawner);
        const casErr = yield* Effect.flip(casCmd.install);
        expect(casErr.message).toContain(multiDirExe);
        expect(casReg.registry.writes).toBe(0);

        // 8. Missing Path vs empty ExpandString triggers conflict, and case-only change triggers Ordinal conflict.
        const missingReg = fakePowerShell("");
        missingReg.registry.hasPath = false;
        let flippedMissing = false;
        missingReg.registry.onBeforeWrite = () => {
          if (!flippedMissing) {
            flippedMissing = true;
            missingReg.registry.hasPath = true;
            missingReg.registry.path = "";
          }
        };
        const missingCmd = yield* commandIn(
          { home, platform: "win32", env: {} },
          missingReg.spawner,
        );
        yield* missingCmd.install;
        expect(flippedMissing).toBe(true);
        expect(missingReg.registry.writes).toBe(1);

        const caseReg = fakePowerShell("C:\\UserTools");
        let flippedCase = false;
        caseReg.registry.onBeforeWrite = () => {
          if (!flippedCase) {
            flippedCase = true;
            caseReg.registry.path = "c:\\usertools";
          }
        };
        const caseCmd = yield* commandIn({ home, platform: "win32", env: {} }, caseReg.spawner);
        yield* caseCmd.install;
        expect(flippedCase).toBe(true);
        expect(caseReg.registry.path).toBe(`c:\\usertools;${binDir}`);

        // 9. Post-compare, pre-commit KTM transaction conflict aborts both install and uninstall without blind overwrite.
        const txInstallReg = fakePowerShell("C:\\UserTools");
        let txInstallTick = 0;
        txInstallReg.registry.onAfterCompareBeforeCommit = () => {
          txInstallTick += 1;
          txInstallReg.registry.path = `C:\\Concurrent${txInstallTick}`;
        };
        const txInstallCmd = yield* commandIn(
          { home, platform: "win32", env: {} },
          txInstallReg.spawner,
        );
        const txInstallErr = yield* Effect.flip(txInstallCmd.install);
        expect(txInstallErr.message).toContain("Your Windows PATH changed while installing zxcz.");
        expect(txInstallReg.registry.writes).toBe(0);

        const txUninstallReg = fakePowerShell(`C:\\UserTools;${binDir}`);
        const txUninstallCmd = yield* commandIn(
          { home, platform: "win32", env: {} },
          txUninstallReg.spawner,
        );
        yield* txUninstallCmd.install;
        let txUninstallTick = 0;
        txUninstallReg.registry.onAfterCompareBeforeCommit = () => {
          txUninstallTick += 1;
          txUninstallReg.registry.path = `C:\\Concurrent${txUninstallTick};${binDir}`;
        };
        const txUninstallErr = yield* Effect.flip(txUninstallCmd.uninstall);
        expect(txUninstallErr.message).toContain("Your Windows PATH changed while removing zxcz.");

        // 10. Non-string registry Path type (e.g. REG_MULTI_SZ / REG_DWORD) fails closed with zero writes.
        const invalidKindReg = fakePowerShell("C:\\UserTools", {}, { userPathKind: "Invalid" });
        const invalidKindCmd = yield* commandIn(
          { home, platform: "win32", env: {} },
          invalidKindReg.spawner,
        );
        const invalidKindErr = yield* Effect.flip(invalidKindCmd.install);
        expect(invalidKindErr.message).toContain("Could not read your PATH");
        expect(invalidKindReg.registry.writes).toBe(0);

        // 11. Corrupt odd-byte-length or invalid UTF-16LE registry Path fails closed with zero writes.
        const corruptReg = fakePowerShell("C:\\UserTools");
        corruptReg.registry.corruptRawBytes = true;
        const corruptCmd = yield* commandIn(
          { home, platform: "win32", env: {} },
          corruptReg.spawner,
        );
        const corruptErr = yield* Effect.flip(corruptCmd.install);
        expect(corruptErr.message).toContain("Could not read your PATH");
        expect(corruptReg.registry.writes).toBe(0);
      }),
  );
});
