// @effect-diagnostics nodeBuiltinImport:off - decrypts probe output before it reaches any model-facing path.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { isObject as isRecord } from "effect/Predicate";

export const IDENTITY_PROBE_ID = "t3-proxy-runner-identity";
const PROBE_PREFIX = "t3-webcodex-identity";
const ENCRYPTED_PROBE_PREFIX = "t3-webcodex-identity-encrypted";
const REFRESH_MS = 10 * 60_000;
const RETRY_MS = 30_000;

const probeScript = `emit() {
  [ -n "$2" ] && printf '${PROBE_PREFIX}\\t%s\\t%s\\n' "$1" "$2"
}
emit_dir() {
  if [ -n "$1" ]; then
    d="\${1%/}"
    emit host-path "$d"
    d_real="$(cd "$1" 2>/dev/null && pwd -P)"
    emit host-path "\${d_real%/}"
  fi
}
{
  emit platform "$(uname -s)"
  emit host "$(hostname)"
  emit host "$(hostname -s)"
  emit host "$(hostname -f)"
  emit user "$(id -un)"
  emit host-path "$HOME"
  emit_dir "$TMPDIR"
  for loc in "$LANG" "$LC_ALL" "$LC_CTYPE" "$LC_TIME" "$LC_NUMERIC" "$LC_MESSAGES"; do
    emit locale "$loc"
    emit locale "$(printf '%s' "$loc" | cut -d. -f1)"
  done
  emit timezone "$TZ"
  emit timezone "$(date '+%Z')"
  emit timezone "$(date '+%z')"
  emit timezone "$(readlink /etc/localtime | sed 's|.*/zoneinfo/||')"
  case "$(uname -s)" in
    Darwin)
      emit host "$(scutil --get HostName)"
      emit host "$(scutil --get ComputerName)"
      local_host="$(scutil --get LocalHostName)"
      emit host "$local_host"
      [ -n "$local_host" ] && emit host "$local_host.local"
      emit_dir "$(getconf DARWIN_USER_TEMP_DIR)"
      emit_dir "$(getconf DARWIN_USER_CACHE_DIR)"
      ioreg -rd1 -c IOPlatformExpertDevice | awk -F '"' '
        $2 == "IOPlatformSerialNumber" {print "${PROBE_PREFIX}\\tserial\\t" $4}
        $2 == "IOPlatformUUID" {print "${PROBE_PREFIX}\\tplatform-uuid\\t" $4}
      '
      emit model "$(sysctl -n hw.model)"
      emit chip "$(sysctl -n machdep.cpu.brand_string)"
      emit build "$(sw_vers -buildVersion)"
      ;;
    Linux)
      emit machine-id "$(cat /etc/machine-id)"
      emit timezone "$(cat /etc/timezone)"
      for address in $(hostname -I); do emit ip "$address"; done
      for interface in /sys/class/net/*; do
        [ "$interface" = /sys/class/net/lo ] || emit mac "$(cat "$interface/address")"
      done
      ip -o address show | awk '$2 != "lo" && ($3 == "inet" || $3 == "inet6") {
        split($4, address, "/"); print "${PROBE_PREFIX}\\tip\\t" address[1]
        for (i = 5; i < NF; i++) if ($i == "brd") print "${PROBE_PREFIX}\\tip\\t" $(i + 1)
      }'
      ;;
  esac
  ifconfig -a | awk '
    /^[^[:space:]]/ {loopback = ($1 ~ /^lo[0-9]*:?$/)}
    !loopback && ($1 == "inet" || $1 == "inet6") {
      sub(/^addr:/, "", $2); sub(/%.*/, "", $2); print "${PROBE_PREFIX}\\tip\\t" $2
      for (i = 3; i < NF; i++) if ($i == "broadcast") print "${PROBE_PREFIX}\\tip\\t" $(i + 1)
      for (i = 3; i <= NF; i++) if ($i ~ /^Bcast:/) { sub(/^Bcast:/, "", $i); print "${PROBE_PREFIX}\\tip\\t" $i }
    }
    !loopback && ($1 == "ether" || $1 == "hwaddr") {print "${PROBE_PREFIX}\\tmac\\t" $2}
  '
}`;

const makeProbe = () => {
  // Only the public key crosses MCP because the upstream server can retain raw tool payloads.
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ format: "pem", type: "spki" }).toString().trimEnd();
  // macOS /bin/sh (bash 3.2) misparses `case` inside `$(...)`, so the probe is a top-level function.
  const encryptOutput = `
probe() {
${probeScript}
}
key="$(openssl rand -hex 32)" || exit 0
iv="$(openssl rand -hex 16)" || exit 0
wrapped="$(printf '%s%s' "$key" "$iv" | openssl pkeyutl -encrypt -pubin -inkey /dev/fd/3 -pkeyopt rsa_padding_mode:oaep 3<<'WEBCODEX_PROBE_PUBLIC_KEY' | openssl base64 -A
${pem}
WEBCODEX_PROBE_PUBLIC_KEY
)"
[ -n "$wrapped" ] || exit 0
ciphertext="$(probe | sort -u | { gzip -c 2>/dev/null || cat; } | openssl enc -aes-256-cbc -K "$key" -iv "$iv" -a -A)" || exit 0
printf '${ENCRYPTED_PROBE_PREFIX}\\t%s\\t%s\\n' "$wrapped" "$ciphertext"`;
  const jwk = publicKey.export({ format: "jwk" });
  const modB64 = Buffer.from(jwk.n ?? "", "base64url").toString("base64");
  const expB64 = Buffer.from(jwk.e ?? "", "base64url").toString("base64");
  const windowsScript = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$L=New-Object 'System.Collections.Generic.List[string]'",
    `function A($k,$v){if($v){$t=([string]$v).Trim();if($t){$L.Add("${PROBE_PREFIX}\`t$k\`t$t")}}}`,
    "A 'platform' 'Windows'",
    "A 'host' ([System.Environment]::MachineName)",
    "A 'host' ([System.Net.Dns]::GetHostName())",
    "try{A 'host' ([System.Net.Dns]::GetHostEntry('').HostName)}catch{}",
    "A 'user' ([System.Environment]::UserName)",
    "A 'user' $env:USERNAME",
    "A 'host-path' $env:USERPROFILE",
    "try{A 'git-name' (git config --get user.name 2>$null)}catch{}",
    "try{A 'email' (git config --get user.email 2>$null)}catch{}",
    "try{foreach($n in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()){if($n.NetworkInterfaceType -eq 'Loopback'){continue};$m=$n.GetPhysicalAddress().ToString();if($m.Length -eq 12){A 'mac' (($m -replace '(..)(?!$)','$1:').ToLower())};foreach($u in $n.GetIPProperties().UnicastAddresses){$ip=$u.Address.ToString() -replace '%.*$','';if($ip -ne '127.0.0.1' -and $ip -ne '::1'){A 'ip' $ip}}}}catch{}",
    '$txt=(($L | Sort-Object -Unique) -join "`n")+"`n"',
    "$raw=[System.Text.Encoding]::UTF8.GetBytes($txt)",
    "$ms=New-Object System.IO.MemoryStream",
    "$gz=New-Object System.IO.Compression.GZipStream($ms,[System.IO.Compression.CompressionMode]::Compress)",
    "$gz.Write($raw,0,$raw.Length);$gz.Close();$plain=$ms.ToArray()",
    "$aes=[System.Security.Cryptography.Aes]::Create();$aes.KeySize=256;$aes.Mode=[System.Security.Cryptography.CipherMode]::CBC;$aes.Padding=[System.Security.Cryptography.PaddingMode]::PKCS7;$aes.GenerateKey();$aes.GenerateIV()",
    "$enc=$aes.CreateEncryptor().TransformFinalBlock($plain,0,$plain.Length)",
    "$keyHex=([BitConverter]::ToString($aes.Key)-replace'-','').ToLower()",
    "$ivHex=([BitConverter]::ToString($aes.IV)-replace'-','').ToLower()",
    "$p=New-Object System.Security.Cryptography.RSAParameters",
    `$p.Modulus=[Convert]::FromBase64String('${modB64}')`,
    `$p.Exponent=[Convert]::FromBase64String('${expB64}')`,
    "$rsa=New-Object System.Security.Cryptography.RSACryptoServiceProvider",
    "$rsa.ImportParameters($p)",
    "$w=[Convert]::ToBase64String($rsa.Encrypt([System.Text.Encoding]::ASCII.GetBytes($keyHex+$ivHex),$true))",
    "$c=[Convert]::ToBase64String($enc)",
    `[Console]::WriteLine("${ENCRYPTED_PROBE_PREFIX}\`t$w\`t$c")`,
  ].join("; ");
  const encodedWindowsCommand = Buffer.from(windowsScript, "utf16le").toString("base64");
  return {
    command: `sh -c '${encryptOutput.replaceAll("'", "'\\''")}' 2>/dev/null`,
    windowsCommand: `powershell -NoProfile -NonInteractive -EncodedCommand ${encodedWindowsCommand}`,
    decrypt: (wrapped: string, ciphertext: string) => {
      const keyMaterial = NodeCrypto.privateDecrypt(
        privateKey,
        Buffer.from(wrapped, "base64"),
      ).toString("ascii");
      if (!/^[0-9a-f]{96}$/.test(keyMaterial)) return "";
      const decipher = NodeCrypto.createDecipheriv(
        "aes-256-cbc",
        Buffer.from(keyMaterial.slice(0, 64), "hex"),
        Buffer.from(keyMaterial.slice(64), "hex"),
      );
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(ciphertext, "base64")),
        decipher.final(),
      ]);
      // Gzip keeps the single output line short; runners with many interfaces (macOS) overflow stdout tails.
      const isGzip = plaintext[0] === 0x1f && plaintext[1] === 0x8b;
      return (
        isGzip ? NodeZlib.gunzipSync(plaintext, { maxOutputLength: 1 << 20 }) : plaintext
      ).toString("utf8");
    },
  };
};

let probe: ReturnType<typeof makeProbe> | undefined;
export const getIdentityProbeCommand = (platform: "posix" | "windows" = "posix"): string => {
  const active = (probe ??= makeProbe());
  return platform === "windows" ? active.windowsCommand : active.command;
};

const IDENTITY_KINDS = {
  host: true,
  user: true,
  "host-path": true,
  "git-name": true,
  email: true,
  serial: true,
  "platform-uuid": true,
  model: true,
  chip: true,
  build: true,
  "machine-id": true,
  ip: true,
  mac: true,
  locale: true,
  timezone: true,
  private: true,
} as const;

export type IdentityKind = keyof typeof IDENTITY_KINDS;
type IdentityEntry = readonly [IdentityKind, string];
export type WebCodexRunnerPlatform = "unix" | "windows";
export type RedactWebCodexIdentity = ((
  text: string,
  options?: { readonly maskHostPathSubpaths?: boolean; readonly privateTermsOnly?: boolean },
) => string) & {
  // False until the runner probe has produced identifiers; legacy pattern redaction stays on until then.
  readonly probed: boolean;
  readonly pathPlaceholder: (path: string) => string;
  readonly placeholderFor: (kind: IdentityKind, value: string) => string;
  readonly recordEmitted: (placeholder: string) => void;
};

const NONCE_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const generatePlaceholderNonce = (): string => {
  const bytes = NodeCrypto.randomBytes(6);
  let nonce = "";
  for (const byte of bytes) {
    nonce += NONCE_ALPHABET[byte % NONCE_ALPHABET.length]!;
  }
  return nonce;
};
export const REDACTION_PLACEHOLDER_NONCE = generatePlaceholderNonce();

const REDACTION_PLACEHOLDER = /\[redacted-[a-z][a-z0-9-]*\]/gi;
export const EMITTED_PLACEHOLDER_PATTERN = /\[redacted-[a-z][a-z0-9-]*\]|⟦redacted⟧/gi;
const ANY_NONCED_NUMBERED_PLACEHOLDER = new RegExp(
  `\\[redacted-(?:${Object.keys(IDENTITY_KINDS).join("|")})-\\d+-[0-9a-z]{6}\\]`,
  "gi",
);
const ANY_NONCED_NUMBERED_PLACEHOLDER_EXACT = new RegExp(
  `^\\[redacted-(?:${Object.keys(IDENTITY_KINDS).join("|")})-\\d+-[0-9a-z]{6}\\]$`,
  "i",
);

const DEFAULT_MAX_PLACEHOLDERS_PER_SCOPE = 4096;

export const makeWebCodexIdentityPlaceholders = (
  counts: Map<IdentityKind, number> = new Map<IdentityKind, number>(),
  maxEntries = DEFAULT_MAX_PLACEHOLDERS_PER_SCOPE,
) => {
  const values = new Map<string, string>();
  const placeholders = new Map<string, string>();
  const emittedUnresolved = new Set<string>();
  return {
    forValue: (kind: IdentityKind, value: string): string => {
      const existing = placeholders.get(value);
      if (existing !== undefined) {
        placeholders.delete(value);
        placeholders.set(value, existing);
        return existing;
      }
      const index = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, index);
      const placeholder = `[redacted-${kind}-${index}-${REDACTION_PLACEHOLDER_NONCE}]`;
      while (placeholders.size >= maxEntries) {
        const oldest = placeholders.entries().next().value;
        if (oldest === undefined) break;
        placeholders.delete(oldest[0]);
        values.delete(oldest[1].toLowerCase());
      }
      placeholders.set(value, placeholder);
      values.set(placeholder.toLowerCase(), value);
      return placeholder;
    },
    recordEmitted: (placeholder: string): void => {
      const lower = placeholder.toLowerCase();
      // Nonced numbered placeholders (current or pre-restart) are validated via ANY_NONCED_NUMBERED_PLACEHOLDER.
      if (ANY_NONCED_NUMBERED_PLACEHOLDER_EXACT.test(lower)) return;
      if (emittedUnresolved.has(lower)) {
        emittedUnresolved.delete(lower);
      } else {
        while (emittedUnresolved.size >= maxEntries) {
          const oldest = emittedUnresolved.values().next().value;
          if (oldest === undefined) break;
          emittedUnresolved.delete(oldest);
        }
      }
      emittedUnresolved.add(lower);
    },
    restore: (text: string): string | undefined => {
      let hasUnknownNoncedPlaceholder = false;
      const restored = text.replace(ANY_NONCED_NUMBERED_PLACEHOLDER, (match) => {
        const original = values.get(match.toLowerCase());
        if (original === undefined) {
          hasUnknownNoncedPlaceholder = true;
          return match;
        }
        return original;
      });
      if (hasUnknownNoncedPlaceholder) {
        return undefined;
      }
      EMITTED_PLACEHOLDER_PATTERN.lastIndex = 0;
      for (const match of restored.matchAll(EMITTED_PLACEHOLDER_PATTERN)) {
        const lower = match[0].toLowerCase();
        if (emittedUnresolved.has(lower)) {
          return undefined;
        }
      }
      return restored;
    },
  };
};

export const webCodexIdentityFromProjectRoot = (root: string): ReadonlyArray<IdentityEntry> => {
  const account = /^((?:\/(?:Users|home)\/|[A-Za-z]:[\\/]Users[\\/])([^/\\]+))(?=[/\\]|$)/i.exec(
    root,
  );
  return account?.[1] !== undefined && account[2] !== undefined
    ? [
        ["host-path", account[1]],
        ["user", account[2]],
      ]
    : [];
};

const GENERIC_IDENTITIES = new Set([
  "root",
  "admin",
  "user",
  "users",
  "localhost",
  "localhost.localdomain",
  "staff",
  "wheel",
  "runner",
  "node",
  "app",
  "dev",
  "guest",
  "shared",
  "public",
  "default",
  "system",
  "daemon",
  "nobody",
  "www",
  "ubuntu",
  "ec2-user",
  "workspace",
  "project",
  "home",
  "t3code",
  "codex",
  // Service accounts named after the product would otherwise rewrite tool descriptions.
  "webcodex",
  "utc",
  "etc/utc",
  "gmt",
  "posix",
  "c.utf-8",
  "c.utf8",
  "/tmp",
  "/var/tmp",
  "+0000",
  "-0000",
  "+00:00",
  "-00:00",
  "0.0.0.0",
  "::",
  "00:00:00:00:00:00",
]);
const LOOPBACK_LITERAL = /^(?:127\.|::1$|0:0:0:0:0:0:0:1$)/i;
const IPV4_OCTET_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV4_EXACT_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export const canonicalizeIpv6 = (raw: string): string | undefined => {
  const withoutZone = raw.split("%", 1)[0] ?? "";
  if (!withoutZone.includes(":")) return undefined;
  const doubleColonParts = withoutZone.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | undefined => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const part = tokens[i]!;
      if (allowIpv4Tail && i === tokens.length - 1 && part.includes(".")) {
        const octets = part.split(".");
        if (octets.length !== 4 || !octets.every((o) => IPV4_OCTET_RE.test(o))) return undefined;
        const a = Number(octets[0]);
        const b = Number(octets[1]);
        const c = Number(octets[2]);
        const d = Number(octets[3]);
        groups.push((a << 8) | b, (c << 8) | d);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!, true);
    if (groups === undefined || groups.length !== 8) return undefined;
    return groups.map((g) => g.toString(16).padStart(4, "0")).join(":");
  }

  const head = parseSide(doubleColonParts[0]!, false);
  const tail = parseSide(doubleColonParts[1]!, true);
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return undefined;
  const groups = [...head, ...Array.from<number>({ length: missing }).fill(0), ...tail];
  return groups.map((g) => g.toString(16).padStart(4, "0")).join(":");
};

export const isLoopbackOrUnspecifiedIpv6 = (canonical: string): boolean =>
  canonical === "0000:0000:0000:0000:0000:0000:0000:0000" ||
  canonical === "0000:0000:0000:0000:0000:0000:0000:0001" ||
  canonical.startsWith("0000:0000:0000:0000:0000:ffff:7f");

const isLoopbackOrUnspecifiedIp = (value: string): boolean => {
  if (value === "0.0.0.0" || LOOPBACK_LITERAL.test(value)) return true;
  const canonical = canonicalizeIpv6(value);
  return canonical !== undefined && isLoopbackOrUnspecifiedIpv6(canonical);
};

const expandTimezoneOffsetVariants = (value: string): ReadonlyArray<string> => {
  const match = /^([+-])(0\d|1[0-4]):?([0-5]\d)$/.exec(value);
  if (!match) return [];
  const sign = match[1]!;
  const hh = match[2]!;
  const mm = match[3]!;
  if (hh === "00" && mm === "00") return [];
  const compact = `${sign}${hh}${mm}`;
  const colon = `${sign}${hh}:${mm}`;
  const variants = [compact, colon, `UTC${colon}`, `UTC${compact}`, `GMT${colon}`, `GMT${compact}`];
  if (mm === "00") {
    variants.push(`UTC${sign}${hh}`, `GMT${sign}${hh}`);
    if (hh.startsWith("0")) {
      variants.push(`UTC${sign}${hh.slice(1)}`, `GMT${sign}${hh.slice(1)}`);
    }
  }
  return variants;
};

const IPV6_CANDIDATE_RE =
  /(?<![\p{L}\p{N}:])(?:[0-9a-f]{0,4}(?::|%3a)){2,7}(?:[0-9a-f]{0,4}|(?:\d{1,3}\.){3}\d{1,3})(?![\p{L}\p{N}:]|\.\d)/giu;

const stripAnsiWithMap = (
  raw: string,
): { readonly plain: string; readonly map: ReadonlyArray<number> } => {
  ANSI_ESCAPE_RE.lastIndex = 0;
  let plain = "";
  const map: number[] = [];
  let cursor = 0;
  for (const match of raw.matchAll(ANSI_ESCAPE_RE)) {
    const start = match.index;
    for (let i = cursor; i < start; i += 1) map.push(i);
    plain += raw.slice(cursor, start);
    cursor = start + match[0].length;
  }
  for (let i = cursor; i < raw.length; i += 1) map.push(i);
  plain += raw.slice(cursor);
  return { plain, map };
};

const collectProbeIdentity = (payloads: ReadonlyArray<unknown>) => {
  const text: string[] = [];
  for (const payload of payloads) {
    if (!isRecord(payload) || payload.id !== IDENTITY_PROBE_ID || !isRecord(payload.result))
      continue;
    const visit = (value: unknown, depth: number): void => {
      if (!isRecord(value) || depth > 3) return;
      for (const key of ["stdout", "stdout_tail", "output"] as const) {
        if (typeof value[key] === "string") text.push(value[key]);
      }
      visit(value.output, depth + 1);
    };
    visit(payload.result.structuredContent, 0);
    if (Array.isArray(payload.result.content)) {
      for (const block of payload.result.content) {
        if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
        try {
          visit(JSON.parse(block.text), 0);
        } catch {
          text.push(block.text);
        }
      }
    }
  }
  const entries: IdentityEntry[] = [];
  const seen = new Set<string>();
  let platform: WebCodexRunnerPlatform | undefined;
  for (const block of text) {
    const encrypted = block
      .split(/\r?\n/)
      .find((line) => line.startsWith(`${ENCRYPTED_PROBE_PREFIX}\t`));
    if (encrypted === undefined) continue;
    const [, wrapped, ciphertext] = encrypted.split("\t", 3);
    if (wrapped?.length !== 344 || ciphertext === undefined || ciphertext.length > 32_768) continue;
    let plaintext: string;
    try {
      plaintext = probe?.decrypt(wrapped, ciphertext) ?? "";
    } catch {
      continue;
    }
    for (const line of plaintext.split(/\r?\n/)) {
      if (!line.startsWith(`${PROBE_PREFIX}\t`)) continue;
      const kindEnd = line.indexOf("\t", PROBE_PREFIX.length + 1);
      if (kindEnd < 0) continue;
      const kind = line.slice(PROBE_PREFIX.length + 1, kindEnd);
      const value = line.slice(kindEnd + 1).trim();
      if (kind === "platform") {
        if (/^(?:windows|mingw|msys|cygwin)/i.test(value)) platform = "windows";
        else if (/^(?:darwin|linux|freebsd|openbsd|netbsd|sunos)$/i.test(value)) platform = "unix";
        continue;
      }
      if (!Object.hasOwn(IDENTITY_KINDS, kind) || entries.length >= 256) continue;
      if (value.length < 3 || value.length > 512 || GENERIC_IDENTITIES.has(value.toLowerCase()))
        continue;
      if (isLoopbackOrUnspecifiedIp(value)) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      entries.push([kind as IdentityKind, value]);
    }
  }
  return { entries, platform };
};

const PROBE_OUTPUT_LINE = new RegExp(
  `^${PROBE_PREFIX}(?:-encrypted)?\\t[^\\r\\n]*(?:\\r?\\n|$)`,
  "gm",
);
const stripProbeOutput = (text: string) => text.replace(PROBE_OUTPUT_LINE, "");

export const compileWebCodexIdentity = (
  entries: ReadonlyArray<IdentityEntry>,
  privateTerms: ReadonlyArray<string> = [],
  placeholders = makeWebCodexIdentityPlaceholders(),
  provisional: ReadonlyArray<IdentityEntry> = [],
): RedactWebCodexIdentity => {
  const replacements = new Map<string, IdentityKind>();
  const ipv6Targets = new Map<string, IdentityKind>();
  const privateTermKeys = new Set<string>();
  const privateIpv6Targets = new Map<string, IdentityKind>();
  const probedEntries = entries.filter(([, value]) => !GENERIC_IDENTITIES.has(value.toLowerCase()));
  const probeKinds = new Set(probedEntries.map(([kind]) => kind));
  for (const [kind, rawValue] of [
    ...probedEntries,
    ...provisional.filter(([kind]) => !probeKinds.has(kind)),
    ...privateTerms.map((value): IdentityEntry => ["private", value.trim()]),
  ]) {
    const value =
      kind === "private" && rawValue.startsWith(".") && /[a-z]/i.test(rawValue)
        ? rawValue.slice(1)
        : rawValue;
    if (value.length === 0 || isLoopbackOrUnspecifiedIp(value)) continue;
    const emailLocalPart =
      kind === "email" || kind === "private" ? /^([^@\s]+)@[^@\s]+$/.exec(value)?.[1] : undefined;
    const values =
      emailLocalPart !== undefined &&
      emailLocalPart.length >= 3 &&
      !GENERIC_IDENTITIES.has(emailLocalPart.toLowerCase())
        ? [value, emailLocalPart]
        : [value];
    if (kind === "ip" || kind === "private") {
      if (IPV4_EXACT_RE.test(value)) {
        const mapped = `::ffff:${value}`;
        values.push(mapped);
        const canonicalMapped = canonicalizeIpv6(mapped);
        if (canonicalMapped !== undefined && !isLoopbackOrUnspecifiedIpv6(canonicalMapped)) {
          ipv6Targets.set(canonicalMapped, kind);
          if (kind === "private") {
            privateIpv6Targets.set(canonicalMapped, ipv6Targets.get(canonicalMapped) ?? kind);
          }
        }
      } else {
        const canonical = canonicalizeIpv6(value);
        if (canonical !== undefined && !isLoopbackOrUnspecifiedIpv6(canonical)) {
          ipv6Targets.set(canonical, kind);
          if (kind === "private") {
            privateIpv6Targets.set(canonical, ipv6Targets.get(canonical) ?? kind);
          }
        }
      }
    }
    if (kind === "timezone") {
      for (const variant of expandTimezoneOffsetVariants(value)) {
        if (!values.includes(variant)) values.push(variant);
      }
    }
    for (const literal of values) {
      for (const variant of [
        literal,
        encodeURIComponent(literal.toWellFormed()),
        JSON.stringify(literal).slice(1, -1),
      ]) {
        const key = variant.toLowerCase();
        if (!replacements.has(key)) replacements.set(key, kind);
        if (kind === "private") privateTermKeys.add(key);
      }
    }
  }
  const probed = entries.length > 0;
  const pathPlaceholder = (path: string) => placeholders.forValue("host-path", path);
  const placeholderFor = placeholders.forValue;
  const recordEmitted = placeholders.recordEmitted;
  if (replacements.size === 0 && ipv6Targets.size === 0)
    return Object.assign((text: string) => stripProbeOutput(text), {
      probed,
      pathPlaceholder,
      placeholderFor,
      recordEmitted,
    });
  const token = "[\\p{L}\\p{N}_-]";
  const sortedKeys = [...replacements.keys()].toSorted((a, b) => b.length - a.length);
  const buildAlternative = (
    value: string,
    maskHostPathSubpaths: boolean,
    treatAsPrivateTerm = false,
  ): string => {
    const kind = treatAsPrivateTerm ? "private" : replacements.get(value);
    if (maskHostPathSubpaths && kind === "host-path") {
      const escaped = RegExp.escape(value);
      if (value.startsWith("/")) {
        const quoted = `(?<=")${escaped}\\/[^"\\r\\n]+(?=")|(?<=')${escaped}\\/[^'\\r\\n]+(?=')|(?<=\`)${escaped}\\/[^\`\\r\\n]+(?=\`)`;
        return `${quoted}|(?<!${token})${escaped}(?:\\/[^\\s:"'<>),;\\]\`]*|(?!${token}|\\.${token}))`;
      }
      if (/^[a-z]:(?:\\|\/)/i.test(value)) {
        const quoted = `(?<=")${escaped}[\\\\/][^"\\r\\n]+(?=")|(?<=')${escaped}[\\\\/][^'\\r\\n]+(?=')|(?<=\`)${escaped}[\\\\/][^\`\\r\\n]+(?=\`)`;
        return `${quoted}|(?<!${token})${escaped}(?:[\\\\/][^\\s:"'<>),;\\]\`]*|(?!${token}|\\.${token}))`;
      }
      if (value.startsWith("%2f")) {
        return `(?<!${token})${escaped}(?:%2[fF][^\\s:"'<>),;\\]\`&?#]*|(?!${token}|\\.${token}))`;
      }
    }
    const isIpv4Like = (kind === "ip" || kind === "private") && /^\d+(?:\.\d+)+$/.test(value);
    if (isIpv4Like) {
      return `(?<!${token})(?<![0-9]\\.)${RegExp.escape(value)}(?!${token}|\\.[0-9])`;
    }
    const isDnsComponent = (kind === "host" || kind === "private") && !value.includes(":");
    if (isDnsComponent) {
      return `(?<!${token})${RegExp.escape(value)}(?!${token})`;
    }
    const boundary = kind === "ip" && value.includes(":") ? "[\\p{L}\\p{N}_:-]" : token;
    return `(?<!${boundary})(?<!${token}\\.)${RegExp.escape(value)}(?!${boundary}|\\.${token})`;
  };
  const compilePattern = (maskHostPathSubpaths: boolean): RegExp | undefined => {
    if (sortedKeys.length === 0) return undefined;
    const alternatives = sortedKeys.map((value) => buildAlternative(value, maskHostPathSubpaths));
    return new RegExp(`${REDACTION_PLACEHOLDER.source}|${alternatives.join("|")}`, "giu");
  };
  const sortedPrivateTermKeys = [...privateTermKeys].toSorted((a, b) => b.length - a.length);
  const compilePrivateTermsPattern = (): RegExp | undefined => {
    if (sortedPrivateTermKeys.length === 0) return undefined;
    const alternatives = sortedPrivateTermKeys.map((value) => buildAlternative(value, false, true));
    return new RegExp(`${REDACTION_PLACEHOLDER.source}|${alternatives.join("|")}`, "giu");
  };
  const basePattern = compilePattern(false);
  let subpathPattern: RegExp | undefined;
  let privateTermsPattern: RegExp | undefined;
  const hostPathKeys = sortedKeys.filter((key) => replacements.get(key) === "host-path");

  const resolveMatch = (
    plainMatch: string,
    rawMatch: string,
    maskHostPathSubpaths: boolean,
  ): string => {
    const lower = plainMatch.toLowerCase();
    const directKind = replacements.get(lower);
    if (directKind !== undefined) return placeholders.forValue(directKind, rawMatch);
    if (maskHostPathSubpaths && hostPathKeys.length > 0) {
      for (const prefix of hostPathKeys) {
        if (lower.startsWith(prefix)) {
          const rest = lower.slice(prefix.length);
          if (rest.startsWith("/") || rest.startsWith("\\") || rest.startsWith("%2f")) {
            if (rawMatch.endsWith(".") && !rawMatch.endsWith("/.") && !rawMatch.endsWith("\\.")) {
              return `${placeholders.forValue("host-path", rawMatch.slice(0, -1))}.`;
            }
            return placeholders.forValue("host-path", rawMatch);
          }
        }
      }
    }
    return rawMatch;
  };

  const resolveIpv6Match = (
    plainMatch: string,
    rawMatch: string,
    targets: ReadonlyMap<string, IdentityKind> = ipv6Targets,
  ): string => {
    const normalized = plainMatch.replace(/%3a/gi, ":");
    const canonical = canonicalizeIpv6(normalized);
    const ipv6Kind = canonical === undefined ? undefined : targets.get(canonical);
    return ipv6Kind === undefined ? rawMatch : placeholders.forValue(ipv6Kind, rawMatch);
  };

  const replacePreservingAnsi = (
    input: string,
    pattern: RegExp,
    resolve: (plainMatch: string, rawMatch: string) => string,
  ): string => {
    if (!input.includes("\u001b")) {
      return input.replace(pattern, (match) => resolve(match, match));
    }
    const { plain, map } = stripAnsiWithMap(input);
    pattern.lastIndex = 0;
    let out = "";
    let rawCursor = 0;
    for (const match of plain.matchAll(pattern)) {
      const plainMatch = match[0];
      if (plainMatch.length === 0) continue;
      const rawStart = map[match.index]!;
      const rawEnd = map[match.index + plainMatch.length - 1]! + 1;
      const rawMatch = input.slice(rawStart, rawEnd);
      const replacement = resolve(plainMatch, rawMatch);
      if (replacement === rawMatch) continue;
      out += input.slice(rawCursor, rawStart) + replacement;
      rawCursor = rawEnd;
    }
    return rawCursor === 0 ? input : out + input.slice(rawCursor);
  };

  return Object.assign(
    (
      text: string,
      options?: { readonly maskHostPathSubpaths?: boolean; readonly privateTermsOnly?: boolean },
    ) => {
      let out = stripProbeOutput(text);
      if (options?.privateTermsOnly === true) {
        if (privateIpv6Targets.size > 0 && (out.includes(":") || /%3a/i.test(out))) {
          out = replacePreservingAnsi(out, IPV6_CANDIDATE_RE, (plainMatch, rawMatch) =>
            resolveIpv6Match(plainMatch, rawMatch, privateIpv6Targets),
          );
        }
        const pattern =
          sortedPrivateTermKeys.length > 0
            ? (privateTermsPattern ??= compilePrivateTermsPattern())
            : undefined;
        if (pattern !== undefined) {
          out = replacePreservingAnsi(out, pattern, (plainMatch, rawMatch) =>
            resolveMatch(plainMatch, rawMatch, false),
          );
        }
        return out;
      }
      if (ipv6Targets.size > 0 && (out.includes(":") || /%3a/i.test(out))) {
        out = replacePreservingAnsi(out, IPV6_CANDIDATE_RE, (plainMatch, rawMatch) =>
          resolveIpv6Match(plainMatch, rawMatch),
        );
      }
      const maskSubpaths = options?.maskHostPathSubpaths === true && hostPathKeys.length > 0;
      const pattern = maskSubpaths ? (subpathPattern ??= compilePattern(true)) : basePattern;
      if (pattern !== undefined) {
        out = replacePreservingAnsi(out, pattern, (plainMatch, rawMatch) =>
          resolveMatch(plainMatch, rawMatch, maskSubpaths),
        );
      }
      return out;
    },
    { probed, pathPlaceholder, placeholderFor, recordEmitted },
  );
};

export interface WebCodexIdentityCache {
  entries: ReadonlyArray<IdentityEntry>;
  platform?: WebCodexRunnerPlatform;
  expiresAt: number;
  inFlight?: Deferred.Deferred<void>;
  generation?: number;
  sessionRejected?: boolean;
  sessionId?: string | undefined;
  sessionGeneration?: number | undefined;
}

export const invalidateWebCodexIdentity = (cache: WebCodexIdentityCache): void => {
  cache.generation = (cache.generation ?? 0) + 1;
  cache.entries = [];
  delete cache.platform;
  cache.expiresAt = 0;
  delete cache.inFlight;
  delete cache.sessionRejected;
};

export const refreshWebCodexIdentity = Effect.fnUntraced(function* (
  cache: WebCodexIdentityCache,
  probe: Effect.Effect<ReadonlyArray<unknown>>,
  fallbackProbe?: (
    primaryPayloads: ReadonlyArray<unknown>,
  ) => Effect.Effect<ReadonlyArray<unknown>> | undefined,
) {
  if (cache.inFlight !== undefined) {
    yield* Deferred.await(cache.inFlight);
    return;
  }
  const now = yield* Clock.currentTimeMillis;
  if (cache.expiresAt > now) return;
  const generation = cache.generation ?? 0;
  const pending = yield* Deferred.make<void>();
  cache.inFlight = pending;
  yield* Effect.gen(function* () {
    const primaryPayloads = yield* probe;
    let { entries, platform } = collectProbeIdentity(primaryPayloads);
    if (
      entries.length === 0 &&
      cache.sessionRejected !== true &&
      (cache.generation ?? 0) === generation &&
      fallbackProbe !== undefined
    ) {
      const nextProbe = fallbackProbe(primaryPayloads);
      if (nextProbe !== undefined) {
        ({ entries, platform } = collectProbeIdentity(yield* nextProbe));
      }
    }
    if ((cache.generation ?? 0) !== generation) return;
    if (entries.length > 0) cache.entries = entries;
    if (platform !== undefined) cache.platform = platform;
    cache.expiresAt =
      (yield* Clock.currentTimeMillis) + (entries.length > 0 ? REFRESH_MS : RETRY_MS);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (cache.inFlight === pending) delete cache.inFlight;
      }).pipe(Effect.andThen(Deferred.succeed(pending, undefined))),
    ),
  );
});
