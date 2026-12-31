import type { ServerSelfUpdateOutcome } from "@t3tools/contracts";

// Protocol 4 launchers coordinate selection writes and reconcile the unit. A remote update
// replaces only the child, so an installed protocol-3 launcher stays until a local update or
// service install restarts the service.
export const SERVICE_LAUNCHER_PROTOCOL = 4 as const;
/** Launchers this runtime runs under. Protocol 3 has the same IPC and durable format, and
    refusing it stops every remote update until someone opens a shell on the host. */
export type SupportedLauncherProtocol = 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
export const isSupportedLauncherProtocol = (
  protocol: unknown,
): protocol is SupportedLauncherProtocol =>
  protocol === 3 || protocol === SERVICE_LAUNCHER_PROTOCOL;
export const SERVICE_LAUNCHER_CONTEXT_ENV = "T3_SERVICE_LAUNCHER_CONTEXT";
export const SERVICE_ENV_FILE = "service.env";
export const SERVICE_STATE_FILE = "service-state.json";
export const SERVICE_LEDGER_MARKER = ".service-ledger-v5";
const SERVICE_STATE_LEDGER_PROTOCOL = 5;
export const PROBATION_CAPABILITY = "probation-v1";
export const SERVICE_HEALTH_PROBE_HEADER = "x-t3-service-health-probe";
/** Set by the unit or launch agent to its own file name, so the launcher can
    find the definition that started it. */
export const SERVICE_UNIT_ENV = "ZXCZ_BOOT_SERVICE_UNIT";
/** Written before explicit stop to distinguish shutdown from update handoff. */
export const SERVICE_STOP_MARKER_FILE = ".service-stopping";
/** Marks a repointed unit whose service still runs the old version; launcher startup clears it. */
export const SERVICE_RESTART_PENDING_FILE = ".restart-pending";
/** Held by a Windows launcher while it runs: Task Scheduler tracks only the task's console host. */
export const SERVICE_LAUNCHER_LOCK_FILE = "service-launcher.lock";
/** Held by a launcher while it has, or is about to start, a server: an SSH launch waits for that
    server instead of starting its own. Released while the launcher idles. */
export const SERVICE_SERVING_LOCK_FILE = "service-serving.lock";

const unquoteSystemdValue = (raw: string) =>
  (raw.startsWith('"') && raw.endsWith('"')
    ? raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\")
    : raw
  ).replaceAll("%%", "%");

const unescapeXmlText = (value: string) =>
  value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

const unquoteWindowsArgument = (raw: string) =>
  unescapeXmlText(raw).replace(/(\\+)$/, (slashes) => slashes.slice(slashes.length / 2));

/** Whether Task Scheduler's copy of a task is disabled as a whole, not one of its triggers. */
export const serviceTaskIsDisabled = (taskXml: string): boolean =>
  /<Settings>[\s\S]*?<\/Settings>/.exec(taskXml)?.[0].includes("<Enabled>false</Enabled>") === true;

/** schtasks reads undeclared XML in the ANSI code page, but UTF-16LE with a BOM as written. */
export const encodeServiceTask = (taskXml: string): Uint8Array =>
  Buffer.from(`\uFEFF${taskXml}`, "utf16le");

/** A unit file's text: UTF-16LE task files have a BOM, other units (and older tasks) are UTF-8. */
export const decodeServiceUnit = (bytes: Uint8Array): string =>
  bytes[0] === 0xff && bytes[1] === 0xfe
    ? Buffer.from(bytes.buffer, bytes.byteOffset + 2, bytes.byteLength - 2).toString("utf16le")
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");

/** A task as Task Scheduler should hold it while its service must stay stopped. */
export const disabledServiceTask = (taskXml: string): string =>
  serviceTaskIsDisabled(taskXml)
    ? taskXml
    : taskXml.replace("  </Settings>", "    <Enabled>false</Enabled>\n  </Settings>");

function serviceUnitEnvironmentValueOf(
  contents: string,
  name: "ZXCZ_HOME" | "T3CODE_HOME" | "ZXCZ_INSTALL_BIN_DIR",
): string | undefined {
  const systemd = new RegExp(`^Environment=${name}=(.*)$`, "m").exec(contents)?.[1];
  if (systemd !== undefined) return unquoteSystemdValue(systemd.trim());
  const plist = new RegExp(`<key>${name}</key>\\s*<string>([^<]*)</string>`).exec(contents)?.[1];
  return plist === undefined ? undefined : unescapeXmlText(plist);
}

export function serviceUnitBaseDirOf(contents: string): string | undefined {
  const unix = serviceUnitEnvironmentValueOf(contents, "ZXCZ_HOME");
  if (unix !== undefined && unix.trim() !== "") return unix;
  const legacyUnix = serviceUnitEnvironmentValueOf(contents, "T3CODE_HOME");
  if (legacyUnix !== undefined && legacyUnix.trim() !== "") return legacyUnix;
  const task = /<Arguments>[^<]* "--base-dir" "([^"]*)"/.exec(contents)?.[1];
  return task === undefined ? undefined : unquoteWindowsArgument(task);
}

function splitSystemdWords(input: string): Array<string> {
  const words: Array<string> = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        words.push(current.replaceAll("%%", "%"));
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      current += input[i + 1]!;
      i += 1;
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) {
    words.push(current.replaceAll("%%", "%"));
  }
  return words;
}

/**
 * Resolves the effective base directory for a Linux systemd unit after applying
 * `<unit>.d/*.conf` drop-ins in lexicographical order (including empty `ExecStart=`
 * and `Environment=` resets, later `Environment=` overrides, and `--base-dir` flags).
 */
export function systemdEffectiveBaseDirOf(
  unitContents: string,
  dropIns: ReadonlyArray<string> = [],
): string | undefined {
  let zxczHome: string | undefined;
  let t3codeHome: string | undefined;
  let execStartLines: Array<string> = [];

  for (const fileContents of [unitContents, ...dropIns]) {
    let inService = false;
    for (const rawLine of fileContents.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
      if (line.startsWith("[") && line.endsWith("]")) {
        inService = line === "[Service]";
        continue;
      }
      if (!inService) continue;
      if (line.startsWith("Environment=")) {
        const value = line.slice("Environment=".length).trim();
        if (value === "") {
          zxczHome = undefined;
          t3codeHome = undefined;
          continue;
        }
        for (const token of splitSystemdWords(value)) {
          const eq = token.indexOf("=");
          if (eq === -1) continue;
          const key = token.slice(0, eq);
          const val = token.slice(eq + 1);
          if (key === "ZXCZ_HOME") zxczHome = val;
          else if (key === "T3CODE_HOME") t3codeHome = val;
        }
      } else if (line.startsWith("ExecStart=")) {
        const value = line.slice("ExecStart=".length).trim();
        if (value === "") {
          execStartLines = [];
        } else {
          execStartLines.push(value);
        }
      }
    }
  }

  let execStartBaseDir: string | undefined;
  for (const execLine of execStartLines) {
    const words = splitSystemdWords(execLine);
    for (let i = 0; i < words.length; i += 1) {
      const arg = words[i]!;
      if (arg === "--base-dir" && i + 1 < words.length) {
        execStartBaseDir = words[i + 1];
        i += 1;
      } else if (arg.startsWith("--base-dir=")) {
        execStartBaseDir = arg.slice("--base-dir=".length);
      }
    }
  }

  if (execStartBaseDir !== undefined && execStartBaseDir.trim() !== "") return execStartBaseDir;
  if (zxczHome !== undefined && zxczHome.trim() !== "") return zxczHome;
  if (t3codeHome !== undefined && t3codeHome.trim() !== "") return t3codeHome;
  return undefined;
}

export function serviceUnitInstallBinDirOf(contents: string): string | undefined {
  const value = serviceUnitEnvironmentValueOf(contents, "ZXCZ_INSTALL_BIN_DIR")?.trim();
  return value && value.length > 0 ? value : undefined;
}

/**
 * The user unit directory a systemd manager reads, from its UnitPath property. The persistent
 * control directory identifies the manager's config root despite UnitPath overrides.
 */
export function systemdUnitDirectoryOf(unitPath: ReadonlyArray<string>): string | undefined {
  const controlDirectory = unitPath.find(
    (directory) =>
      directory.startsWith("/") &&
      directory.endsWith("/systemd/user.control") &&
      unitPath.includes(directory.slice(0, -".control".length)),
  );
  return controlDirectory?.slice(0, -".control".length);
}

/** The file systemd or launchd appends the service's output to. */
export function serviceUnitLogPathOf(contents: string): string | undefined {
  const systemd = /^StandardOutput=append:(.*)$/m.exec(contents)?.[1];
  if (systemd !== undefined) return unquoteSystemdValue(systemd.trim());
  const plist = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(contents)?.[1];
  return plist === undefined ? undefined : unescapeXmlText(plist);
}

/** The executable an installed unit, plist, or task starts: the launcher's runtime. */
export function serviceUnitProgramOf(contents: string): string | undefined {
  const systemd = /^ExecStart=("(?:\\.|[^"\\])*"|\S+)/m.exec(contents)?.[1];
  if (systemd !== undefined) return unquoteSystemdValue(systemd);
  const plist = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(
    contents,
  )?.[1];
  if (plist !== undefined) return unescapeXmlText(plist);
  const task = /<Arguments>--headless "([^"]*)"/.exec(contents)?.[1];
  return task === undefined ? undefined : unquoteWindowsArgument(task);
}

export interface PendingServiceUpdate {
  readonly id: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly dbPath: string;
  readonly status: "pending";
  readonly capability?: typeof PROBATION_CAPABILITY;
  readonly automatic?: true;
  readonly trialStarted?: true;
  readonly ownershipHold?: true;
  readonly rollbackReason?: string;
}

export type ServiceUpdateRecord = PendingServiceUpdate | ServerSelfUpdateOutcome;

const probationFailureReasons = [
  "candidate-exited",
  "candidate-start-failed",
  "prepared-timeout",
  "readiness",
  "probe-failed",
  "launcher-interrupted",
  "deadline",
] as const;

export type ProbationFailureReason = (typeof probationFailureReasons)[number];

export interface ServiceProbation {
  readonly updateId: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly dbPath: string;
  readonly selectedAt: number;
  readonly deadlineAt: number;
  readonly failureCount: number;
  readonly generation: number;
  readonly generationOpen: boolean;
  readonly childPid?: number;
  readonly stoppedAt?: number;
  readonly rollbackIntent?: true;
  readonly rollbackReason?: ProbationFailureReason;
  readonly ownershipHold?: true;
}

export interface QuarantinedServiceVersion {
  readonly firstFailedAt: number;
  readonly lastFailedAt: number;
  readonly updateId: string;
  readonly reason: ProbationFailureReason;
}

export interface ServiceState {
  readonly protocol: typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly activeVersion: string;
  readonly revision?: number;
  readonly update?: ServiceUpdateRecord;
  readonly probation?: ServiceProbation;
  readonly quarantine?: Readonly<Record<string, QuarantinedServiceVersion>>;
  readonly launcherVersion?: string;
  readonly reconcileLaunchers?: true;
}

export interface ServiceLauncherContext {
  readonly protocol: SupportedLauncherProtocol;
  readonly childVersion: string;
  readonly update?: ServiceUpdateRecord;
  readonly capability?: typeof PROBATION_CAPABILITY;
  readonly generation?: number;
  readonly deadlineAt?: number;
  readonly reconcileLaunchers?: true;
}

export type ServiceLauncherChildMessage =
  | {
      readonly type: "request-update";
      readonly targetVersion: string;
      readonly dbPath: string;
      readonly capability?: typeof PROBATION_CAPABILITY;
      readonly automatic?: true;
    }
  | {
      readonly type: "prepared";
      readonly updateId: string;
      readonly generation?: number;
    }
  | {
      readonly type: "launchers-reconciled";
      readonly updateId: string;
    }
  | {
      readonly type: "readiness-failed";
      readonly updateId: string;
      readonly generation: number;
    }
  | {
      readonly type: "health-result";
      readonly updateId: string;
      readonly generation: number;
      readonly probeId: number;
      readonly healthy: boolean;
    };

export type ServiceLauncherParentMessage =
  | {
      readonly type: "update-accepted";
      readonly updateId: string;
    }
  | {
      readonly type: "update-rejected";
      readonly reason: string;
    }
  | {
      readonly type: "committed";
      readonly updateId: string;
    }
  | {
      readonly type: "selected";
      readonly updateId: string;
      readonly generation: number;
      readonly deadlineAt: number;
    }
  | {
      readonly type: "stabilized";
      readonly updateId: string;
      readonly generation: number;
    }
  | {
      readonly type: "health-probe";
      readonly updateId: string;
      readonly generation: number;
      readonly probeId: number;
    }
  | {
      /** Shut down as on SIGTERM, which Windows cannot deliver. */
      readonly type: "stop";
    };

const SEMVER_NUMBER = "(?:0|[1-9]\\d*)";
const SEMVER_PRERELEASE = `(?:${SEMVER_NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const EXACT_SERVICE_VERSION = new RegExp(
  `^${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}(?:-${SEMVER_PRERELEASE}(?:\\.${SEMVER_PRERELEASE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

export const isExactServiceVersion = (version: string): boolean =>
  EXACT_SERVICE_VERSION.test(version);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function decodeServiceUpdate(value: unknown): ServiceUpdateRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { id, fromVersion, targetVersion, status } = value;
  if (
    typeof id !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) ||
    typeof fromVersion !== "string" ||
    !isExactServiceVersion(fromVersion) ||
    typeof targetVersion !== "string" ||
    !isExactServiceVersion(targetVersion)
  ) {
    return undefined;
  }
  if (status === "pending") {
    return typeof value.dbPath === "string" &&
      value.dbPath.trim() !== "" &&
      (value.capability === undefined || value.capability === PROBATION_CAPABILITY) &&
      (value.trialStarted === undefined || value.trialStarted === true) &&
      (value.ownershipHold === undefined || value.ownershipHold === true) &&
      (value.rollbackReason === undefined ||
        (typeof value.rollbackReason === "string" &&
          /^[a-z0-9:-]{1,70}$/i.test(value.rollbackReason)))
      ? {
          id,
          fromVersion,
          targetVersion,
          dbPath: value.dbPath,
          status,
          ...(value.capability === PROBATION_CAPABILITY
            ? { capability: PROBATION_CAPABILITY }
            : {}),
          ...(value.automatic === true ? { automatic: true as const } : {}),
          ...(value.trialStarted === true ? { trialStarted: true as const } : {}),
          ...(value.ownershipHold === true ? { ownershipHold: true as const } : {}),
          ...(typeof value.rollbackReason === "string"
            ? { rollbackReason: value.rollbackReason }
            : {}),
        }
      : undefined;
  }
  if (
    (status === "committed" || status === "rolled-back" || status === "failed") &&
    (value.reason === undefined || (typeof value.reason === "string" && value.reason.trim() !== ""))
  ) {
    return {
      id,
      fromVersion,
      targetVersion,
      status,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    };
  }
  return undefined;
}

export function compareExactServiceVersions(left: string, right: string): number {
  const parse = (version: string) => {
    const withoutBuild = version.split("+", 1)[0] ?? version;
    const separator = withoutBuild.indexOf("-");
    const core = separator === -1 ? withoutBuild : withoutBuild.slice(0, separator);
    const prerelease = separator === -1 ? undefined : withoutBuild.slice(separator + 1);
    const [major = "0", minor = "0", patch = "0"] = core.split(".");
    return {
      core: [BigInt(major), BigInt(minor), BigInt(patch)] as const,
      prerelease: prerelease?.split(".") ?? [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const x = a.core[index] ?? 0n;
    const y = b.core[index] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isFailureReason = (value: unknown): value is ProbationFailureReason =>
  probationFailureReasons.some((reason) => reason === value);

function decodeProbation(
  value: unknown,
  update: ServiceUpdateRecord | undefined,
): ServiceProbation | undefined {
  if (
    !isRecord(value) ||
    update?.status !== "pending" ||
    update.capability !== PROBATION_CAPABILITY
  )
    return undefined;
  const {
    selectedAt,
    deadlineAt,
    failureCount,
    generation,
    generationOpen,
    childPid,
    stoppedAt,
    rollbackIntent,
    rollbackReason,
    ownershipHold,
  } = value;
  if (
    value.updateId !== update.id ||
    value.fromVersion !== update.fromVersion ||
    value.targetVersion !== update.targetVersion ||
    value.dbPath !== update.dbPath ||
    !isCount(selectedAt) ||
    !isCount(deadlineAt) ||
    deadlineAt <= selectedAt ||
    !isCount(failureCount) ||
    failureCount > 3 ||
    !isCount(generation) ||
    generation === 0 ||
    typeof generationOpen !== "boolean" ||
    (childPid !== undefined && (!isCount(childPid) || childPid === 0)) ||
    (stoppedAt !== undefined && (!isCount(stoppedAt) || generationOpen !== false)) ||
    (rollbackIntent !== undefined && rollbackIntent !== true) ||
    (ownershipHold !== undefined && ownershipHold !== true) ||
    (rollbackIntent === true ? !isFailureReason(rollbackReason) : rollbackReason !== undefined)
  )
    return undefined;
  return {
    updateId: update.id,
    fromVersion: update.fromVersion,
    targetVersion: update.targetVersion,
    dbPath: update.dbPath,
    selectedAt,
    deadlineAt,
    failureCount,
    generation,
    generationOpen,
    ...(typeof childPid === "number" ? { childPid } : {}),
    ...(typeof stoppedAt === "number" ? { stoppedAt } : {}),
    ...(rollbackIntent === true && isFailureReason(rollbackReason)
      ? { rollbackIntent, rollbackReason }
      : {}),
    ...(ownershipHold === true ? { ownershipHold } : {}),
  };
}

function decodeQuarantine(value: unknown): ServiceState["quarantine"] {
  if (!isRecord(value)) return undefined;
  const entries: Array<readonly [string, QuarantinedServiceVersion]> = [];
  for (const [version, entry] of Object.entries(value)) {
    if (!isExactServiceVersion(version) || !isRecord(entry)) return undefined;
    const { firstFailedAt, lastFailedAt, updateId, reason } = entry;
    if (
      !isCount(firstFailedAt) ||
      !isCount(lastFailedAt) ||
      lastFailedAt < firstFailedAt ||
      typeof updateId !== "string" ||
      updateId.length === 0 ||
      !isFailureReason(reason)
    )
      return undefined;
    entries.push([version, { firstFailedAt, lastFailedAt, updateId, reason }]);
  }
  return Object.fromEntries(entries);
}

export function decodeServiceState(value: unknown): ServiceState | undefined {
  if (!isRecord(value)) return undefined;
  const update = value.update === undefined ? undefined : decodeServiceUpdate(value.update);
  const probation =
    value.probation === undefined ? undefined : decodeProbation(value.probation, update);
  const quarantine =
    value.quarantine === undefined ? undefined : decodeQuarantine(value.quarantine);
  const launcherVersion = value.launcherVersion;
  const revision = value.revision;
  if (
    (revision !== undefined &&
      (!isCount(revision) ||
        (value.protocol === SERVICE_STATE_LEDGER_PROTOCOL ? revision === 0 : revision !== 0))) ||
    (value.reconcileLaunchers !== undefined &&
      (value.reconcileLaunchers !== true ||
        update?.status !== "committed" ||
        launcherVersion === undefined)) ||
    (value.probation !== undefined && probation === undefined) ||
    (value.quarantine !== undefined && quarantine === undefined) ||
    (launcherVersion !== undefined &&
      (typeof launcherVersion !== "string" || !isExactServiceVersion(launcherVersion))) ||
    (probation?.rollbackIntent === true &&
      quarantine?.[probation.targetVersion]?.updateId !== probation.updateId) ||
    // A protocol-3 installer can select a protocol-4 runtime.
    (value.protocol === SERVICE_STATE_LEDGER_PROTOCOL
      ? launcherVersion === undefined || quarantine === undefined
      : !isSupportedLauncherProtocol(value.protocol)) ||
    typeof value.activeVersion !== "string" ||
    !isExactServiceVersion(value.activeVersion) ||
    (value.update !== undefined && update === undefined) ||
    (update !== undefined &&
      compareExactServiceVersions(update.targetVersion, update.fromVersion) <= 0) ||
    (update?.status === "pending" &&
      (probation?.targetVersion ?? update.fromVersion) !== value.activeVersion) ||
    (update?.status === "committed" && update.targetVersion !== value.activeVersion) ||
    ((update?.status === "rolled-back" || update?.status === "failed") &&
      update.fromVersion !== value.activeVersion)
  ) {
    return undefined;
  }
  return {
    protocol: SERVICE_LAUNCHER_PROTOCOL,
    activeVersion: value.activeVersion,
    ...(revision === undefined ? {} : { revision }),
    ...(value.reconcileLaunchers === true ? { reconcileLaunchers: true as const } : {}),
    ...(probation === undefined ? {} : { probation }),
    ...(quarantine === undefined ? {} : { quarantine }),
    ...(typeof launcherVersion === "string" ? { launcherVersion } : {}),
    ...(update === undefined ? {} : { update }),
  };
}

export function serviceStateHasLedger(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return (
      isRecord(parsed) &&
      parsed.protocol === SERVICE_STATE_LEDGER_PROTOCOL &&
      parsed.launcherVersion !== undefined &&
      parsed.quarantine !== undefined &&
      decodeServiceState(parsed) !== undefined
    );
  } catch {
    return false;
  }
}

export function serializeServiceState(state: ServiceState): string {
  const durableLedger =
    state.probation !== undefined ||
    state.quarantine !== undefined ||
    state.launcherVersion !== undefined ||
    (state.update?.status === "pending" && state.update.capability === PROBATION_CAPABILITY);
  return `${JSON.stringify(
    {
      ...state,
      protocol: durableLedger ? SERVICE_STATE_LEDGER_PROTOCOL : state.protocol,
    },
    null,
    2,
  )}\n`;
}

export function parseServiceState(value: string): ServiceState | undefined {
  try {
    return decodeServiceState(JSON.parse(value) as unknown);
  } catch {
    return undefined;
  }
}

export function parseLegacyServiceState(value: string) {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== 2 ||
      parsed.protocol !== 2 ||
      typeof parsed.activeVersion !== "string" ||
      !isExactServiceVersion(parsed.activeVersion)
    ) {
      return undefined;
    }
    return { protocol: 2, activeVersion: parsed.activeVersion } as const;
  } catch {
    return undefined;
  }
}

export function serviceStateHasPendingUpdate(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) && isRecord(parsed.update) && parsed.update.status === "pending";
  } catch {
    return false;
  }
}

export function serviceStateProtocol(value: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) && typeof parsed.protocol === "number" ? parsed.protocol : undefined;
  } catch {
    return undefined;
  }
}

export function serviceStateActiveVersion(value: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) &&
      typeof parsed.activeVersion === "string" &&
      isExactServiceVersion(parsed.activeVersion)
      ? parsed.activeVersion
      : undefined;
  } catch {
    return undefined;
  }
}

export function decodeServiceLauncherContext(value: string): ServiceLauncherContext | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    !isSupportedLauncherProtocol(parsed.protocol) ||
    typeof parsed.childVersion !== "string" ||
    !isExactServiceVersion(parsed.childVersion)
  ) {
    return undefined;
  }
  const update = parsed.update === undefined ? undefined : decodeServiceUpdate(parsed.update);
  if (parsed.update !== undefined && update === undefined) return undefined;
  const selectedVersion =
    update?.status === "pending" || update?.status === "committed"
      ? update.targetVersion
      : update === undefined
        ? parsed.childVersion
        : update.fromVersion;
  if (parsed.childVersion !== selectedVersion) {
    return undefined;
  }
  const capability = parsed.capability === PROBATION_CAPABILITY ? PROBATION_CAPABILITY : undefined;
  const generation = parsed.generation;
  const deadlineAt = parsed.deadlineAt;
  if (
    (generation !== undefined &&
      (!isCount(generation) ||
        generation === 0 ||
        capability === undefined ||
        update?.status !== "pending" ||
        update.capability !== capability)) ||
    (deadlineAt !== undefined && (!isCount(deadlineAt) || generation === undefined)) ||
    (parsed.reconcileLaunchers !== undefined &&
      (parsed.reconcileLaunchers !== true ||
        capability === undefined ||
        update?.status !== "committed"))
  )
    return undefined;
  return {
    protocol: parsed.protocol,
    childVersion: parsed.childVersion,
    ...(capability === undefined ? {} : { capability }),
    ...(generation === undefined ? {} : { generation }),
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    ...(parsed.reconcileLaunchers === true ? { reconcileLaunchers: true as const } : {}),
    ...(update === undefined ? {} : { update }),
  };
}

export function decodeServiceLauncherChildMessage(
  value: unknown,
): ServiceLauncherChildMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.type === "request-update" &&
    typeof value.targetVersion === "string" &&
    typeof value.dbPath === "string"
  ) {
    return {
      type: value.type,
      targetVersion: value.targetVersion,
      dbPath: value.dbPath,
      ...(value.capability === PROBATION_CAPABILITY ? { capability: PROBATION_CAPABILITY } : {}),
      ...(value.automatic === true ? { automatic: true as const } : {}),
    };
  }
  const { type, updateId, generation, probeId } = value;
  if (typeof updateId !== "string") return undefined;
  if (type === "launchers-reconciled") return { type, updateId };
  if (type === "prepared" && (generation === undefined || isCount(generation))) {
    return { type, updateId, ...(generation === undefined ? {} : { generation }) };
  }
  if (!isCount(generation)) return undefined;
  if (type === "readiness-failed") return { type, updateId, generation };
  if (type === "health-result" && isCount(probeId) && typeof value.healthy === "boolean") {
    return { type, updateId, generation, probeId, healthy: value.healthy };
  }
  return undefined;
}

export function decodeServiceLauncherParentMessage(
  value: unknown,
): ServiceLauncherParentMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type === "update-rejected" && typeof value.reason === "string") {
    return { type: value.type, reason: value.reason };
  }
  if (value.type === "update-accepted" && typeof value.updateId === "string") {
    return { type: value.type, updateId: value.updateId };
  }
  if (value.type === "stop") return { type: value.type };
  const { type, updateId, generation, probeId, deadlineAt } = value;
  if (typeof updateId !== "string") return undefined;
  if (type === "committed") return { type, updateId };
  if (!isCount(generation)) return undefined;
  if (type === "stabilized") return { type, updateId, generation };
  if (type === "selected" && isCount(deadlineAt)) return { type, updateId, generation, deadlineAt };
  if (type === "health-probe" && isCount(probeId)) return { type, updateId, generation, probeId };
  return undefined;
}
