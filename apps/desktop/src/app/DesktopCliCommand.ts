// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.access has no execute check.
import * as NodeFSP from "node:fs/promises";

import type { DesktopCliCommandState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { pathSetup, readUserLoginShell } from "@t3tools/shared/shell";

import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-cli-command");

export class DesktopCliCommandError extends Schema.TaggedError<DesktopCliCommandError>()(
  "DesktopCliCommandError",
  { message: Schema.String },
) {}

const userCandidates = (home: string) => [`${home}/.local/bin`, `${home}/bin`];

// Older builds also linked into these macOS folders. Such a link is found, updated in place, and
// removed, but no new link goes there.
const knownLocations = (home: string, platform: NodeJS.Platform) =>
  platform === "darwin"
    ? [...userCandidates(home), "/opt/homebrew/bin", "/usr/local/bin"]
    : userCandidates(home);

const pathEntries = (value: string | undefined, separator: string) =>
  (value ?? "").split(separator).filter((entry) => entry.length > 0);

const sameWindowsPath = (left: string, right: string) =>
  left.replace(/[\\/]+$/, "").toLowerCase() === right.replace(/[\\/]+$/, "").toLowerCase();

// Preserve REG_EXPAND_SZ and %VAR% expansion; notify Explorer with WM_SETTINGCHANGE.
// Failed reads must exit nonzero to prevent replacing PATH wholesale.
const WINDOWS_USER_PATH_SCRIPT = `
$ErrorActionPreference = 'Stop'
if ($env:ZXCZ_SET -eq '1') {
  Add-Type -Namespace Zxcz -Name Env -MemberDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32;

public static class Env {
  private static readonly IntPtr HKEY_CURRENT_USER = new IntPtr(unchecked((int)0x80000001));
  private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
  private const uint KEY_QUERY_VALUE = 0x0001;
  private const uint KEY_SET_VALUE = 0x0002;
  private const uint REG_SZ = 1;
  private const uint REG_EXPAND_SZ = 2;
  private const int ERROR_FILE_NOT_FOUND = 2;
  private const int ERROR_NOT_SUPPORTED = 50;
  private const int ERROR_CALL_NOT_IMPLEMENTED = 120;

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);

  [DllImport("ktmw32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateTransaction(IntPtr lpTransactionAttributes, IntPtr UOW, uint CreateOptions, uint IsolationLevel, uint IsolationFlags, uint Timeout, string Description);

  [DllImport("ktmw32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CommitTransaction(IntPtr TransactionHandle);

  [DllImport("ktmw32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool RollbackTransaction(IntPtr TransactionHandle);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  private static extern int RegCreateKeyTransactedW(IntPtr hKey, string lpSubKey, uint Reserved, string lpClass, uint dwOptions, uint samDesired, IntPtr lpSecurityAttributes, out IntPtr phkResult, out uint lpdwDisposition, IntPtr hTransaction, IntPtr pExtendedParemeter);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  private static extern int RegQueryValueExW(IntPtr hKey, string lpValueName, IntPtr lpReserved, out uint lpType, byte[] lpData, ref uint lpcbData);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  private static extern int RegSetValueExW(IntPtr hKey, string lpValueName, uint Reserved, uint dwType, byte[] lpData, uint cbData);

  [DllImport("advapi32.dll")]
  private static extern int RegCloseKey(IntPtr hKey);

  private static bool IsTxConflict(int code) {
    return code >= 6800 && code <= 6850;
  }

  private static int FallbackMutexCas(string nextPath, string writeKind, bool expectCheck, string expectRaw, string expectKind) {
    using (var mutex = new Mutex(false, @"Local\ZxczDesktopCliUserPath")) {
      bool acquired = false;
      try {
        try {
          acquired = mutex.WaitOne(5000);
        } catch (AbandonedMutexException) {
          acquired = true;
        }
        if (!acquired) return 42;
        using (var key = Registry.CurrentUser.CreateSubKey("Environment")) {
          if (key == null) return 1;
          bool hasPath = Array.IndexOf(key.GetValueNames(), "Path") >= 0;
          string currentRaw = hasPath ? Convert.ToString(key.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames)) ?? "" : "";
          string currentKind = !hasPath ? "Missing" : (key.GetValueKind("Path") == RegistryValueKind.String ? "String" : "ExpandString");
          if (expectCheck) {
            if (!string.Equals(currentKind, expectKind, StringComparison.Ordinal) || !string.Equals(currentRaw, expectRaw, StringComparison.Ordinal)) {
              return 42;
            }
          }
          var kind = string.Equals(writeKind, "String", StringComparison.Ordinal) ? RegistryValueKind.String : RegistryValueKind.ExpandString;
          key.SetValue("Path", nextPath, kind);
          return 0;
        }
      } finally {
        if (acquired) mutex.ReleaseMutex();
      }
    }
  }

  public static int SetUserPathTransacted(string nextPath, string writeKind, bool expectCheck, string expectRaw, string expectKind) {
    IntPtr hTx = CreateTransaction(IntPtr.Zero, IntPtr.Zero, 0, 0, 0, 5000, "zxcz-user-path");
    if (hTx == IntPtr.Zero || hTx == INVALID_HANDLE_VALUE) {
      int txErr = Marshal.GetLastWin32Error();
      if (txErr == ERROR_NOT_SUPPORTED || txErr == ERROR_CALL_NOT_IMPLEMENTED) {
        return FallbackMutexCas(nextPath, writeKind, expectCheck, expectRaw, expectKind);
      }
      return IsTxConflict(txErr) ? 42 : (txErr != 0 ? txErr : 1);
    }
    IntPtr hKey = IntPtr.Zero;
    try {
      uint disp;
      int rc = RegCreateKeyTransactedW(HKEY_CURRENT_USER, "Environment", 0, null, 0, KEY_QUERY_VALUE | KEY_SET_VALUE, IntPtr.Zero, out hKey, out disp, hTx, IntPtr.Zero);
      if (rc == ERROR_NOT_SUPPORTED || rc == ERROR_CALL_NOT_IMPLEMENTED) {
        RollbackTransaction(hTx);
        return FallbackMutexCas(nextPath, writeKind, expectCheck, expectRaw, expectKind);
      }
      if (rc != 0) {
        RollbackTransaction(hTx);
        return IsTxConflict(rc) ? 42 : rc;
      }

      uint regType = 0;
      uint cbData = 0;
      rc = RegQueryValueExW(hKey, "Path", IntPtr.Zero, out regType, null, ref cbData);
      string currentKind;
      string currentRaw;
      if (rc == ERROR_FILE_NOT_FOUND) {
        currentKind = "Missing";
        currentRaw = "";
      } else if (rc == 0) {
        byte[] buf = new byte[cbData];
        rc = RegQueryValueExW(hKey, "Path", IntPtr.Zero, out regType, buf, ref cbData);
        if (rc != 0) {
          RollbackTransaction(hTx);
          return IsTxConflict(rc) ? 42 : rc;
        }
        currentKind = regType == REG_SZ ? "String" : "ExpandString";
        string decoded = cbData >= 2 ? Encoding.Unicode.GetString(buf, 0, (int)cbData) : "";
        currentRaw = decoded.EndsWith("\0", StringComparison.Ordinal) ? decoded.Substring(0, decoded.Length - 1) : decoded;
      } else {
        RollbackTransaction(hTx);
        return IsTxConflict(rc) ? 42 : rc;
      }

      if (expectCheck) {
        if (!string.Equals(currentKind, expectKind, StringComparison.Ordinal) || !string.Equals(currentRaw, expectRaw, StringComparison.Ordinal)) {
          RollbackTransaction(hTx);
          return 42;
        }
      }

      byte[] writeBytes = Encoding.Unicode.GetBytes((nextPath ?? "") + "\0");
      uint writeType = string.Equals(writeKind, "String", StringComparison.Ordinal) ? REG_SZ : REG_EXPAND_SZ;
      rc = RegSetValueExW(hKey, "Path", 0, writeType, writeBytes, (uint)writeBytes.Length);
      if (rc != 0) {
        RollbackTransaction(hTx);
        return IsTxConflict(rc) ? 42 : rc;
      }

      RegCloseKey(hKey);
      hKey = IntPtr.Zero;

      if (!CommitTransaction(hTx)) {
        int commitErr = Marshal.GetLastWin32Error();
        return IsTxConflict(commitErr) ? 42 : (commitErr != 0 ? commitErr : 1);
      }
      return 0;
    } finally {
      if (hKey != IntPtr.Zero) RegCloseKey(hKey);
      CloseHandle(hTx);
    }
  }
}
'@
  $code = [Zxcz.Env]::SetUserPathTransacted([string]$env:ZXCZ_PATH, [string]$env:ZXCZ_WRITE_KIND, $env:ZXCZ_EXPECT_CHECK -eq '1', [string]$env:ZXCZ_EXPECT_RAW, [string]$env:ZXCZ_EXPECT_KIND)
  if ($code -ne 0) { exit $code }
  $result = [System.UIntPtr]::Zero
  [void][Zxcz.Env]::SendMessageTimeout([System.IntPtr]0xffff, 0x1A, [System.UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
} elseif ($env:ZXCZ_SCOPE -eq 'effective') {
  $mKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\\\CurrentControlSet\\\\Control\\\\Session Manager\\\\Environment')
  $uKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  $vars = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $builtins = @('SystemDrive','SystemRoot','windir','ProgramFiles','ProgramFiles(x86)','ProgramW6432','CommonProgramFiles','CommonProgramFiles(x86)','CommonProgramW6432','ALLUSERSPROFILE','ProgramData','PUBLIC','USERPROFILE','HOMEDRIVE','HOMEPATH','APPDATA','LOCALAPPDATA','USERNAME','USERDOMAIN','COMPUTERNAME')
  foreach ($b in $builtins) {
    $bv = [System.Environment]::GetEnvironmentVariable($b)
    if ($null -ne $bv) { $vars[$b] = [string]$bv }
  }
  $expand = {
    param([string]$text)
    if ([string]::IsNullOrEmpty($text)) { return '' }
    [regex]::Replace($text, '%([^%]+)%', {
      param($m)
      $k = $m.Groups[1].Value
      if ($vars.ContainsKey($k)) { return $vars[$k] }
      return $m.Value
    })
  }
  if ($mKey) {
    foreach ($name in $mKey.GetValueNames()) {
      if ($name -ieq 'Path') { continue }
      $rawVal = [string]$mKey.GetValue($name, '', 'DoNotExpandEnvironmentNames')
      $vars[$name] = if ($mKey.GetValueKind($name) -eq 'ExpandString') { & $expand $rawVal } else { $rawVal }
    }
  }
  if ($uKey) {
    foreach ($name in $uKey.GetValueNames()) {
      if ($name -ieq 'Path') { continue }
      $rawVal = [string]$uKey.GetValue($name, '', 'DoNotExpandEnvironmentNames')
      $vars[$name] = if ($uKey.GetValueKind($name) -eq 'ExpandString') { & $expand $rawVal } else { $rawVal }
    }
  }
  $mRaw = if ($mKey) { [string]$mKey.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } else { '' }
  $mIsString = ($mKey -ne $null) -and ($mKey.GetValueNames() -contains 'Path') -and ($mKey.GetValueKind('Path') -eq 'String')
  $mExpanded = if ($mIsString) { $mRaw } else { & $expand $mRaw }
  $uRaw = if ($env:ZXCZ_HAS_CANDIDATE -eq '1') {
    [string]$env:ZXCZ_CANDIDATE_PATH
  } elseif ($uKey) {
    [string]$uKey.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  } else {
    ''
  }
  $uIsString = if ($env:ZXCZ_HAS_CANDIDATE -eq '1' -and $env:ZXCZ_CANDIDATE_KIND) {
    $env:ZXCZ_CANDIDATE_KIND -eq 'String'
  } else {
    ($uKey -ne $null) -and ($uKey.GetValueNames() -contains 'Path') -and ($uKey.GetValueKind('Path') -eq 'String')
  }
  $uExpanded = if ($uIsString) { $uRaw } else { & $expand $uRaw }
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$mExpanded;$uExpanded")))
} elseif ($env:ZXCZ_SCOPE -eq 'user-snapshot') {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  $hasPath = ($key -ne $null) -and ($key.GetValueNames() -contains 'Path')
  $kind = if (-not $hasPath) { 'Missing' } elseif ($key.GetValueKind('Path') -eq [Microsoft.Win32.RegistryValueKind]::String) { 'String' } else { 'ExpandString' }
  $raw = if ($hasPath) { [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } else { '' }
  $json = @{ kind = $kind; raw = $raw } | ConvertTo-Json -Compress
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
} else {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  $value = if ($key) { $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } else { '' }
  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$value)))
}
`;

export class DesktopCliCommand extends Context.Service<
  DesktopCliCommand,
  {
    readonly state: Effect.Effect<DesktopCliCommandState>;
    readonly install: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
    readonly uninstall: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
    /** Adds the installed command's folder to PATH in the user's shell startup file. */
    readonly addToPath: Effect.Effect<DesktopCliCommandState, DesktopCliCommandError>;
    /** Installs the command on a fresh install's first launch; removing it in Settings sticks. */
    readonly installOnFirstLaunch: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopCliCommand") {}

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Read the live env: shell discovery patches PATH after startup, and Windows variable
  // names are case-insensitive only on process.env, not on Config's copy of it.
  const env = yield* HostProcess.Environment;
  const path = environment.path;
  const windows = environment.platform === "win32";
  const launcher = DesktopCliShim.launcherPath(environment);
  const legacyLauncher = DesktopCliShim.legacyLauncherPath(environment);
  const binDirectory = path.dirname(launcher);
  const ownedPathMarker = path.join(environment.stateDir, "cli-command-path-entry");
  const firstLaunchMarker = path.join(environment.stateDir, "cli-command-first-launch");

  const fail = (message: string) => new DesktopCliCommandError({ message });
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  // Read before this launch writes either one: an app that ran before left its launcher or
  // settings. Its user may have removed zxcz or chosen another, so only Settings installs there.
  const freshInstall =
    !(yield* exists(launcher)) &&
    !(yield* exists(legacyLauncher)) &&
    !(yield* exists(environment.desktopSettingsPath));
  const writableDirectory = (directory: string) =>
    fs.access(directory, { writable: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const isOurLink = Effect.fn("DesktopCliCommand.isOurLink")(
    function* (link: string) {
      yield* fs.readLink(link);
      // The launcher is a few KB; never read a large binary another command links to.
      const info = yield* fs.stat(link);
      if (info.type !== "File" || Number(info.size) > 16_384) return false;
      const content = yield* fs.readFileString(link);
      return DesktopCliShim.isOwnedShimContent(content);
    },
    Effect.orElseSucceed(() => false),
  );

  // PATH can reach the regular launcher directly; removal still requires isOurLink.
  const runsOurLauncher = Effect.fn("DesktopCliCommand.runsOurLauncher")(
    // Another home's link is marked too, so compare where it leads, not the marker alone.
    function* (candidate: string) {
      const [resolved, ours] = yield* Effect.all([fs.realPath(candidate), fs.realPath(launcher)]);
      if (resolved !== ours) return false;
      const info = yield* fs.stat(candidate);
      if (info.type !== "File" || Number(info.size) > 16_384) return false;
      return DesktopCliShim.isOwnedShimContent(yield* fs.readFileString(candidate));
    },
    Effect.orElseSucceed(() => false),
  );

  const powershell = (overrides: Record<string, string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = env.SystemRoot ?? env.WINDIR;
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            root ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "powershell.exe",
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_USER_PATH_SCRIPT],
            { stdin: "ignore", stderr: "ignore", env: overrides, extendEnv: true },
          ),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
          { concurrency: "unbounded" },
        );
        if (exitCode !== 0) return yield* Effect.fail(`powershell exited with ${exitCode}`);
        return stdout;
      }),
    );
  type UserPathKind = "Missing" | "String" | "ExpandString";
  type WritePathKind = "String" | "ExpandString";

  // Explicit ZXCZ_SET and ZXCZ_SCOPE so inherited env vars can never alter the mode or scope.
  const readUserPathSnapshot = powershell({ ZXCZ_SET: "0", ZXCZ_SCOPE: "user-snapshot" }).pipe(
    Effect.flatMap((encoded) =>
      Effect.try({
        try: () => {
          const parsed = JSON.parse(Buffer.from(encoded.trim(), "base64").toString("utf8")) as {
            readonly kind?: unknown;
            readonly raw?: unknown;
          };
          const kind: UserPathKind =
            parsed.kind === "Missing" || parsed.kind === "String" || parsed.kind === "ExpandString"
              ? parsed.kind
              : "ExpandString";
          const raw = typeof parsed.raw === "string" ? parsed.raw : "";
          return { kind, raw } as const;
        },
        catch: () => "invalid snapshot",
      }),
    ),
    Effect.mapError(() => fail("Could not read your PATH, so it was left unchanged.")),
  );
  const readEffectiveWindowsPath = (candidateUserPath?: string, candidateKind?: WritePathKind) =>
    powershell({
      ZXCZ_SET: "0",
      ZXCZ_SCOPE: "effective",
      ZXCZ_HAS_CANDIDATE: candidateUserPath === undefined ? "0" : "1",
      ...(candidateUserPath === undefined ? {} : { ZXCZ_CANDIDATE_PATH: candidateUserPath }),
      ...(candidateKind === undefined ? {} : { ZXCZ_CANDIDATE_KIND: candidateKind }),
    }).pipe(
      Effect.map((encoded) => Buffer.from(encoded.trim(), "base64").toString("utf8")),
      Effect.mapError(() => fail("Could not read your Windows PATH.")),
    );
  const writeUserPathCas = (
    value: string,
    writeKind: WritePathKind,
    expected: { readonly raw: string; readonly kind: UserPathKind },
  ) =>
    powershell({
      ZXCZ_SET: "1",
      ZXCZ_SCOPE: "user",
      ZXCZ_PATH: value,
      ZXCZ_WRITE_KIND: writeKind,
      ZXCZ_EXPECT_CHECK: "1",
      ZXCZ_EXPECT_RAW: expected.raw,
      ZXCZ_EXPECT_KIND: expected.kind,
    }).pipe(
      Effect.as("written" as const),
      Effect.catch((err) =>
        err === "powershell exited with 42"
          ? Effect.succeed("conflict" as const)
          : Effect.fail(fail("Could not update your PATH.")),
      ),
    );

  const isExecutableFile = Effect.fn("DesktopCliCommand.isExecutableFile")(
    function* (target: string) {
      if ((yield* fs.stat(target)).type !== "File") return false;
      yield* Effect.tryPromise({
        try: () => NodeFSP.access(target, NodeFSP.constants.X_OK),
        catch: () => fail(`${target} is not executable.`),
      });
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const windowsFirstOnPathIn = Effect.fn("DesktopCliCommand.windowsFirstOnPathIn")(function* (
    dirs: ReadonlyArray<string>,
  ) {
    for (const directory of dirs) {
      for (const name of ["zxcz.com", "zxcz.exe", "zxcz.bat", "zxcz.cmd"]) {
        const candidate = path.join(directory, name);
        const isFile = yield* fs.stat(candidate).pipe(
          Effect.map((info) => info.type === "File"),
          Effect.orElseSucceed(() => false),
        );
        if (isFile) return Option.some(candidate);
      }
    }
    return Option.none<string>();
  });

  const windowsFirstOnPath = Effect.gen(function* () {
    const effective = yield* readEffectiveWindowsPath().pipe(Effect.orElseSucceed(() => ""));
    return yield* windowsFirstOnPathIn(pathEntries(effective, ";"));
  });

  const firstOnPath = Effect.gen(function* () {
    if (windows) return yield* windowsFirstOnPath;
    for (const directory of pathEntries(env.PATH, ":")) {
      const candidate = path.join(directory, "zxcz");
      if (yield* isExecutableFile(candidate)) return Option.some(candidate);
    }
    return Option.none<string>();
  });

  const foreignFirstOnPath = Effect.gen(function* () {
    const first = yield* firstOnPath;
    if (Option.isNone(first)) return Option.none<string>();
    if (windows) {
      return sameWindowsPath(first.value, launcher) ? Option.none<string>() : first;
    }
    if (yield* runsOurLauncher(first.value)) return Option.none<string>();
    return first;
  });

  /** A link to this home's launcher; another home's link is marked too. */
  const leadsHere = (link: string) =>
    fs.readLink(link).pipe(
      Effect.map((target) => target === launcher),
      Effect.orElseSucceed(() => false),
    );

  /** A legacy `t3` link belonging strictly to this home's own launcher. */
  const leadsHereLegacy = (link: string) =>
    fs.readLink(link).pipe(
      Effect.map((target) => target === launcher || target === legacyLauncher),
      Effect.orElseSucceed(() => false),
    );

  const installedAt = Effect.gen(function* () {
    if (windows) {
      if (!(yield* exists(ownedPathMarker))) return Option.none<string>();
      const snapshot = yield* readUserPathSnapshot;
      const entries = pathEntries(snapshot.raw, ";");
      return entries.some((entry) => sameWindowsPath(entry, binDirectory))
        ? Option.some(launcher)
        : Option.none<string>();
    }
    for (const directory of knownLocations(environment.homeDirectory, environment.platform)) {
      const link = path.join(directory, "zxcz");
      if (yield* isOurLink(link)) return Option.some(link);
    }
    return Option.none<string>();
  });

  const startupLine = (installedPath: string) => {
    const setup = pathSetup({
      directory: path.dirname(installedPath),
      home: environment.homeDirectory,
      // A Finder or desktop launch may not set SHELL.
      shell: env.SHELL || readUserLoginShell(),
      platform: environment.platform,
      configHome: env.XDG_CONFIG_HOME,
      zdotdir: env.ZDOTDIR,
    });
    if (setup === undefined) return undefined;
    const file = setup.file.startsWith("~/")
      ? path.join(environment.homeDirectory, setup.file.slice(2))
      : setup.file;
    return { ...setup, path: file };
  };
  const hasLine = (setup: { readonly path: string; readonly line: string }) =>
    fs.readFileString(setup.path).pipe(
      Effect.map((content) => content.split("\n").some((line) => line.trim() === setup.line)),
      Effect.orElseSucceed(() => false),
    );

  const folderOnPath = (link: string) =>
    Effect.sync(() =>
      pathEntries(env.PATH, ":").some((entry) => entry.replace(/\/+$/, "") === path.dirname(link)),
    );

  const state: DesktopCliCommand["Service"]["state"] = Effect.gen(function* () {
    if (!environment.isPackaged) {
      return { supported: false, installedPath: null, onPath: false, launcherPath: null } as const;
    }
    const launcherPath = (yield* exists(launcher)) ? launcher : null;
    const found = yield* installedAt;
    // Our link into another T3 home is not this app's command; Install updates it in place.
    const installed =
      windows || (Option.isSome(found) && (yield* leadsHere(found.value)))
        ? found
        : Option.none<string>();
    const shadowedBy = (yield* foreignFirstOnPath).pipe(
      Option.filter((first) => first !== Option.getOrUndefined(found)),
    );
    const shadow = Option.isSome(shadowedBy) ? { shadowedBy: shadowedBy.value } : {};
    const first = yield* firstOnPath;
    const onPath = windows
      ? Option.isSome(installed) && Option.isNone(shadowedBy)
      : Option.isSome(first) && (yield* runsOurLauncher(first.value));
    // Only a folder missing from PATH, with no other t3 first: with one, the added folder (last
    // on PATH) would still not run this t3.
    const setup =
      onPath ||
      Option.isSome(shadowedBy) ||
      Option.isNone(installed) ||
      (yield* folderOnPath(installed.value))
        ? undefined
        : startupLine(installed.value);
    return {
      supported: true,
      installedPath: Option.getOrNull(installed),
      onPath,
      launcherPath,
      ...shadow,
      ...(setup === undefined
        ? {}
        : { pathSetup: { file: setup.file, added: yield* hasLine(setup) } }),
    };
  }).pipe(
    Effect.orElseSucceed(() => ({
      supported: false,
      installedPath: null,
      onPath: false,
      launcherPath: null,
    })),
  );

  const ensureLauncher = DesktopCliShim.install.pipe(
    Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(fail(`Could not set up the zxcz launcher at ${launcher}.`)),
        onSome: () => Effect.void,
      }),
    ),
  );

  const install: DesktopCliCommand["Service"]["install"] = Effect.gen(function* () {
    if (!environment.isPackaged) return yield* fail("The zxcz command needs an installed app.");
    yield* ensureLauncher;
    if (windows) {
      // PATH would split the folder at the `;`, leaving two wrong entries behind.
      if (binDirectory.includes(";")) {
        return yield* fail(
          `zxcz Code cannot put ${binDirectory} on PATH because it has a ";". Run ${launcher} directly.`,
        );
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const snapshot = yield* readUserPathSnapshot;
        const writeKind: WritePathKind = snapshot.kind === "String" ? "String" : "ExpandString";
        const entries = pathEntries(snapshot.raw, ";");
        const alreadyHasBin = entries.some((entry) => sameWindowsPath(entry, binDirectory));
        const nextRawUserPath = alreadyHasBin ? snapshot.raw : [...entries, binDirectory].join(";");
        const effectiveAfterWrite = yield* readEffectiveWindowsPath(nextRawUserPath, writeKind);
        const firstAfterInstall = yield* windowsFirstOnPathIn(
          pathEntries(effectiveAfterWrite, ";"),
        );
        if (
          Option.isSome(firstAfterInstall) &&
          !sameWindowsPath(firstAfterInstall.value, launcher)
        ) {
          return yield* fail(
            `Another zxcz at ${firstAfterInstall.value} runs first in a new terminal. Remove it, or run the launcher directly at ${launcher}.`,
          );
        }
        if (Option.isNone(firstAfterInstall)) {
          return yield* fail(
            `zxcz Code cannot put ${binDirectory} on PATH because "%" expands to another folder. Run ${launcher} directly.`,
          );
        }
        if (alreadyHasBin) return yield* state;
        const outcome = yield* writeUserPathCas(nextRawUserPath, writeKind, snapshot);
        if (outcome === "written") {
          yield* fs
            .writeFileString(ownedPathMarker, `${binDirectory}\n`)
            .pipe(Effect.mapError(() => fail("Added zxcz to your PATH but could not record it.")));
          return yield* state;
        }
      }
      return yield* fail("Your Windows PATH changed while installing zxcz. Please try again.");
    }
    const candidates = userCandidates(environment.homeDirectory);
    const replaced = Option.getOrUndefined(yield* installedAt);
    if (replaced !== undefined) {
      const target = yield* fs.readLink(replaced).pipe(Effect.option);
      if (Option.getOrUndefined(target) === launcher) return yield* state;
    }
    const shadowedBy = yield* foreignFirstOnPath;
    // Our own link into another home runs first too; it is the one this install updates.
    if (Option.isSome(shadowedBy) && shadowedBy.value !== replaced) {
      return yield* fail(
        `Another zxcz at ${shadowedBy.value} runs first in a new terminal. Remove it, or run the launcher directly at ${launcher}.`,
      );
    }
    // An old link of ours is updated where it is, so a command that works now keeps working. It is
    // removed only once a new link exists elsewhere.
    const onPath = pathEntries(env.PATH, ":").map((entry) => entry.replace(/\/+$/, ""));
    for (const directory of new Set([
      ...(replaced === undefined ? [] : [path.dirname(replaced)]),
      ...candidates.filter((candidate) => onPath.includes(candidate)),
      ...candidates.filter((candidate) => !onPath.includes(candidate)),
    ])) {
      const link = path.join(directory, "zxcz");
      const created = (yield* exists(directory))
        ? yield* writableDirectory(directory)
        : yield* fs.makeDirectory(directory, { recursive: true }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
      if (!created) continue;
      // Our own link is swapped in place; anything else there makes symlink fail and stays.
      const staging = `${link}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
      const linked = yield* (
        link === replaced
          ? fs
              .symlink(launcher, staging)
              .pipe(
                Effect.andThen(
                  fs
                    .rename(staging, link)
                    .pipe(Effect.tapError(() => fs.remove(staging).pipe(Effect.ignore))),
                ),
              )
          : fs.symlink(launcher, link)
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!linked) continue;
      if (replaced !== undefined && replaced !== link) {
        yield* fs.remove(replaced).pipe(Effect.ignore);
      }
      // Keep/update a legacy `t3` symlink in the same directory only when absent or owned by this home.
      const legacyLink = path.join(directory, "t3");
      const legacyOwnedHere =
        (yield* isOurLink(legacyLink)) && (yield* leadsHereLegacy(legacyLink));
      const legacyPresent =
        (yield* exists(legacyLink)) ||
        Option.isSome(yield* fs.readLink(legacyLink).pipe(Effect.option));
      if (legacyOwnedHere || !legacyPresent) {
        const legacyStaging = `${legacyLink}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
        yield* (
          legacyOwnedHere
            ? fs
                .symlink(launcher, legacyStaging)
                .pipe(
                  Effect.andThen(
                    fs
                      .rename(legacyStaging, legacyLink)
                      .pipe(Effect.tapError(() => fs.remove(legacyStaging).pipe(Effect.ignore))),
                  ),
                )
            : fs.symlink(launcher, legacyLink)
        ).pipe(Effect.ignore);
      }
      return yield* state;
    }
    return yield* fail(
      `Another zxcz command is already in ~/.local/bin and ~/bin, or neither is writable. Run the launcher directly at ${launcher}.`,
    );
  }).pipe(Effect.withSpan("desktop.cliCommand.install"));

  const uninstall: DesktopCliCommand["Service"]["uninstall"] = Effect.gen(function* () {
    // A first launch put off for the shell PATH must not bring back what the user removed.
    yield* fs.writeFileString(firstLaunchMarker, "").pipe(Effect.ignore);
    if (windows) {
      if (yield* exists(ownedPathMarker)) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const snapshot = yield* readUserPathSnapshot;
          const writeKind: WritePathKind = snapshot.kind === "String" ? "String" : "ExpandString";
          const entries = pathEntries(snapshot.raw, ";");
          const kept = entries.filter((entry) => !sameWindowsPath(entry, binDirectory));
          if (kept.length === entries.length) break;
          const outcome = yield* writeUserPathCas(kept.join(";"), writeKind, snapshot);
          if (outcome === "written") break;
          if (attempt === 2) {
            return yield* fail("Your Windows PATH changed while removing zxcz. Please try again.");
          }
        }
        yield* fs.remove(ownedPathMarker).pipe(Effect.ignore);
      }
      return yield* state;
    }
    for (const directory of knownLocations(environment.homeDirectory, environment.platform)) {
      const zxczLink = path.join(directory, "zxcz");
      if (yield* isOurLink(zxczLink)) {
        yield* fs
          .remove(zxczLink)
          .pipe(Effect.mapError(() => fail(`Could not remove ${zxczLink}.`)));
      }
      const legacyLink = path.join(directory, "t3");
      if ((yield* isOurLink(legacyLink)) && (yield* leadsHereLegacy(legacyLink))) {
        yield* fs
          .remove(legacyLink)
          .pipe(Effect.mapError(() => fail(`Could not remove ${legacyLink}.`)));
      }
    }
    return yield* state;
  }).pipe(Effect.withSpan("desktop.cliCommand.uninstall"));

  // One at a time, so Settings and onboarding cannot both append the line.
  const addToPathPermit = yield* Semaphore.make(1);
  const addToPath: DesktopCliCommand["Service"]["addToPath"] = Effect.gen(function* () {
    const installed = yield* installedAt;
    if (Option.isNone(installed) || !(yield* leadsHere(installed.value))) {
      return yield* fail("Install the zxcz command first.");
    }
    const setup = startupLine(installed.value);
    if (setup === undefined) return yield* fail("zxcz Code cannot add zxcz to this shell's PATH.");
    const shadowedBy = yield* foreignFirstOnPath;
    if (Option.isSome(shadowedBy)) {
      return yield* fail(
        `Another zxcz at ${shadowedBy.value} runs first; zxcz Code leaves it in place.`,
      );
    }
    if (!(yield* folderOnPath(installed.value)) && !(yield* hasLine(setup))) {
      yield* fs.makeDirectory(path.dirname(setup.path), { recursive: true }).pipe(
        Effect.andThen(
          fs.writeFileString(setup.path, `\n# Added by zxcz Code\n${setup.line}\n`, {
            flag: "a",
          }),
        ),
        Effect.mapError(() => fail(`Could not add zxcz to ${setup.file}.`)),
      );
    }
    return yield* state;
  }).pipe(addToPathPermit.withPermits(1), Effect.withSpan("desktop.cliCommand.addToPath"));

  const installOnFirstLaunch: DesktopCliCommand["Service"]["installOnFirstLaunch"] = Effect.gen(
    function* () {
      if (!environment.isPackaged || (yield* exists(firstLaunchMarker))) return;
      // Mark first so a failed or removed install is never retried behind the user's back.
      yield* fs.writeFileString(firstLaunchMarker, "");
      if (!freshInstall) {
        return yield* logInfo("left the zxcz command to Settings on an existing install");
      }
      // Another home's app owns the existing link; only Install in Settings may take it over.
      const existing = Option.getOrUndefined(yield* installedAt);
      if (existing !== undefined) {
        const target = yield* fs.readLink(existing).pipe(Effect.option);
        if (Option.getOrUndefined(target) !== launcher) {
          return yield* logInfo("left another zxcz Code app's zxcz command in place", {
            existing,
          });
        }
      }
      // A zxcz that is not ours in these folders, even off PATH, means the user has one already. On
      // Windows the app never writes there, so any zxcz there is someone else's.
      for (const directory of userCandidates(environment.homeDirectory)) {
        for (const name of windows ? ["zxcz.cmd", "zxcz.exe"] : ["zxcz"]) {
          const other = path.join(directory, name);
          const present =
            (yield* exists(other)) || Option.isSome(yield* fs.readLink(other).pipe(Effect.option));
          if (present && (windows || !(yield* isOurLink(other)))) {
            return yield* logInfo("left the zxcz command to Settings beside another zxcz", {
              other,
            });
          }
        }
      }
      const installed = yield* install;
      yield* logInfo("installed the zxcz command on first launch", {
        installedPath: installed.installedPath,
        onPath: installed.onPath,
      });
    },
  ).pipe(
    // Our own messages are short and name only paths; anything else is logged as a category.
    Effect.catch((error) =>
      logWarning("did not install the zxcz command on first launch", {
        reason: error._tag === "DesktopCliCommandError" ? error.message : "state-write-failed",
      }),
    ),
    Effect.withSpan("desktop.cliCommand.installOnFirstLaunch"),
  );

  return DesktopCliCommand.of({ state, install, uninstall, addToPath, installOnFirstLaunch });
});

export const layer = Layer.effect(DesktopCliCommand, make);
