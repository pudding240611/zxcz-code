// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  hasSecretFastPrefilter,
  isSensitiveHeaderAttribute,
  REDACTED_SECRET,
  scrubSecrets,
} from "@t3tools/shared/secretScrubber";

import { diffPolicyWidening, type PolicySnapshot } from "./PolicyWideningDiff.ts";
import {
  DISABLED_REMOTE_DIAG_SINK,
  type McpWireMetrics,
  type RemoteDiagErrorKind,
  type RemoteDiagOutcome,
  type RemoteDiagSink,
} from "./RemoteDiagnostics.ts";
import {
  beginRemoteWrite,
  endRemoteWrite,
  invalidateRemoteGitCacheForProject,
} from "./RemoteGitCache.ts";
import {
  createRemoteJobTracker,
  extractZxczStructuredContent,
  isSessionExpiredControlError,
  isTransientControlTransportError,
  markSessionExpiredControlError,
  markTransientControlTransportError,
  type RemoteControlCallOptions,
  type RemotePendingWorkState,
  type RemoteStopResult,
  type ZxczStructuredContent,
} from "./RemoteJobBridge.ts";
export { extractZxczStructuredContent, type ZxczStructuredContent };
import {
  exposeReadRevisionStrings,
  parseWorkspaceJson,
  rewriteReadRevisionArgument,
} from "./RemoteRevision.ts";
import type { RemoteBinding } from "./RemoteBinding.ts";
import {
  generateUntrustedDataNonce,
  getActiveTurnNonce,
  isUntrustedRemoteContentTool,
  wrapUntrustedRemoteText,
} from "./TurnTaintGuard.ts";

const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_CORE = `(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}`;
const IPV4_LITERAL = new RegExp(`(?<![A-Za-z0-9.])${IPV4_CORE}(?![A-Za-z0-9]|\\.\\d)`, "g");
const SAFE_IPV4_LITERAL = new RegExp(
  `^(?:127\\.0\\.0\\.1|0\\.0\\.0\\.0|255\\.255\\.255\\.255|192\\.0\\.2\\.${IPV4_OCTET}|198\\.51\\.100\\.${IPV4_OCTET}|203\\.0\\.113\\.${IPV4_OCTET})$`,
);
const PRIVATE_OR_CGNAT_IPV4_LITERAL =
  /^(?:10\.(?:\d{1,3}\.){2}\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|198\.1[89]\.\d{1,3}\.\d{1,3})$/;
const VERSION_PREFIX_CONTEXT =
  /\b(?:version|ver|release|schema|protocol|sdk|build|tag)["']?\s*(?:[:=]\s*)?["']?$/i;
const VERSION_PRERELEASE_SUFFIX =
  /^-(?:alpha|beta|rc|pre|dev|canary|nightly|snapshot|next)(?:\.[0-9A-Za-z]+)?(?![A-Za-z0-9_-])/i;
const URL_OR_ENDPOINT_PREFIX_CONTEXT =
  /(?:[a-z][a-z0-9+.-]*:\/\/(?:[^/\s@]+@)?|\b(?:inet|brd|src|dst|via|host|ssh|connect\s+to\s+host)\s+|\b(?:ip|addr|address|peer|gateway|nameserver|dns|client_ip|remote_addr|host_ip|server|endpoint|proxy)\s*[:=]\s*["']?)$/i;
const CIDR_OR_PORT_SUFFIX = /^(?::\d{1,5}(?:\/|\b)|\/(?:3[0-2]|[12]?\d)(?!\d))/;
const MAC_ADDRESS_LITERAL =
  /(?:(?<![0-9a-f]|:[0-9a-f]{1,4}:)(?:[0-9a-f]{2}:){5}[0-9a-f]{2}(?![0-9a-f]|:[0-9a-f])|(?<![0-9a-f-])(?:[0-9a-f]{2}-){5}[0-9a-f]{2}(?![0-9a-f-]))/gi;
const SAFE_MAC_LITERAL =
  /^(?:00:00:00:00:00:00|ff:ff:ff:ff:ff:ff|00-00-00-00-00-00|ff-ff-ff-ff-ff-ff)$/i;
const IPV6_PREFIX = "(?:[23][0-9a-f]{3}|f[cd][0-9a-f]{2}|fe[89ab][0-9a-f])";
const IPV6_ZONE_UNIT = "(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9_~-])";
const IPV6_ZONE_ID = `%${IPV6_ZONE_UNIT}+(?:\\.+${IPV6_ZONE_UNIT}+)*`;
const IPV6_LITERAL = new RegExp(
  `(?<![A-Za-z0-9]|(?:(?<![A-Za-z0-9])[0-9a-fA-F]{1,4}|:):)${IPV6_PREFIX}(?:(?:(?::[0-9a-f]{1,4}){7}|(?::[0-9a-f]{1,4}){5}:${IPV4_CORE})(?:${IPV6_ZONE_ID})?(?![A-Za-z0-9]|\\.[0-9]|::)|(?::[0-9a-f]{1,4}){0,6}::(?:(?:[0-9a-f]{1,4}:){0,5}${IPV4_CORE}|[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?(?:${IPV6_ZONE_ID}(?![A-Za-z0-9])|(?![A-Za-z0-9]|\\.[0-9]|:(?:[0-9a-fA-F]{1,4}(?![A-Za-z0-9])|:))))`,
  "gi",
);
const IPV4_MAPPED_IPV6_LITERAL = new RegExp(
  `(?<![A-Za-z0-9]|(?:(?<![A-Za-z0-9])[0-9a-fA-F]{1,4}|:):)(?:(?:0{1,4}:){5}|(?:0{1,4}:){1,4}:(?:0{1,4}:){0,4}|::(?:0{1,4}:){0,4})ffff:(?:(${IPV4_CORE})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))(?:${IPV6_ZONE_ID})?(?![A-Za-z0-9]|\\.\\d|::)`,
  "gi",
);
const EXACT_IPV4_CORE = new RegExp(`^${IPV4_CORE}$`);
const EXACT_HEX_GROUP = /^[0-9a-f]{1,4}$/i;

function parseIpv6To16BitGroups(raw: string): ReadonlyArray<number> | undefined {
  const zoneIdx = raw.indexOf("%");
  const addr = zoneIdx === -1 ? raw : raw.slice(0, zoneIdx);
  if (addr.length < 2) return undefined;
  const doubleColonIdx = addr.indexOf("::");
  if (doubleColonIdx !== -1 && addr.indexOf("::", doubleColonIdx + 2) !== -1) {
    return undefined;
  }
  const parseSide = (side: string, allowIpv4Tail: boolean): Array<number> | undefined => {
    if (side.length === 0) return [];
    const parts = side.split(":");
    const groups: Array<number> = [];
    for (let idx = 0; idx < parts.length; idx += 1) {
      const part = parts[idx]!;
      if (allowIpv4Tail && idx === parts.length - 1 && part.includes(".")) {
        if (!EXACT_IPV4_CORE.test(part)) return undefined;
        const octets = part.split(".").map((segment) => Number.parseInt(segment, 10));
        groups.push(((octets[0]! << 8) | octets[1]!) & 0xffff);
        groups.push(((octets[2]! << 8) | octets[3]!) & 0xffff);
      } else {
        if (!EXACT_HEX_GROUP.test(part)) return undefined;
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };
  if (doubleColonIdx === -1) {
    const groups = parseSide(addr, true);
    return groups && groups.length === 8 ? groups : undefined;
  }
  const head = parseSide(addr.slice(0, doubleColonIdx), false);
  const tail = parseSide(addr.slice(doubleColonIdx + 2), true);
  if (!head || !tail || head.length + tail.length > 7) return undefined;
  const zeros = 8 - head.length - tail.length;
  return [...head, ...Array.from({ length: zeros }, () => 0), ...tail];
}

function isSafeIpv6Groups(groups: ReadonlyArray<number>): boolean {
  // RFC 3849 documentation prefix 2001:db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // Loopback ::1 and unspecified ::
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    (groups[7] === 0 || groups[7] === 1)
  ) {
    return true;
  }
  // Safe/documentation IPv4-mapped IPv6 ::ffff:127.0.0.1, ::ffff:192.0.2.x, etc.
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return SAFE_IPV4_LITERAL.test(ipv4);
  }
  return false;
}

function isCompleteSafeIpv6Literal(candidate: string, activeSentinelExact?: RegExp): boolean {
  const zoneIdx = candidate.indexOf("%");
  if (
    zoneIdx !== -1 &&
    !isAlreadyRedactedToken(candidate.slice(zoneIdx + 1), activeSentinelExact)
  ) {
    return false;
  }
  const groups = parseIpv6To16BitGroups(candidate);
  return groups !== undefined && isSafeIpv6Groups(groups);
}
const LOOPBACK_IPV6_WITH_ZONE_LITERAL = new RegExp(
  `(?<![A-Za-z0-9:])((?:(?:0{1,4}:){7}0{0,3}[01]|(?:0{1,4}:){6}0\\.0\\.0\\.[01]|(?:0{1,4}:){1,6}:(?:0{1,4}:){0,5}(?:0{0,3}[01]?|0\\.0\\.0\\.[01])|::(?:0{1,4}:){0,6}(?:0{0,3}[01]?|0\\.0\\.0\\.[01])))(${IPV6_ZONE_ID})(?![A-Za-z0-9])`,
  "gi",
);

function preserveSafeIpv6RedactZone(match: string, replacer: (raw: string) => string): string {
  const zoneIdx = match.indexOf("%");
  if (zoneIdx === -1) return match;
  return `${match.slice(0, zoneIdx)}%${replacer(match.slice(zoneIdx + 1))}`;
}
// Disjoint placeholder atom so partial binding substitutions inside composite hosts/users stay matchable without backtracking.
const REDACTED_NONWORD_ATOM = "(?:⟦redacted(?:#\\d+)?⟧|\\u0001WS_[0-9a-f]{32}_[0-9a-f]{8}\\u0002)";
const FQDN_LABEL = `(?:${REDACTED_NONWORD_ATOM}|[a-zA-Z0-9])(?:(?:${REDACTED_NONWORD_ATOM}|[a-zA-Z0-9-]){0,61}(?:${REDACTED_NONWORD_ATOM}|[a-zA-Z0-9]))?`;
// Leading-dot negative lookbehind keeps dotfiles like `.env.local` intact while redacting real `*.local` hosts.
const PRIVATE_FQDN_LITERAL = new RegExp(
  `(?<![A-Za-z0-9_.-])${FQDN_LABEL}(?:\\.${FQDN_LABEL})*\\.(?:ts\\.net|local|internal|lan|home\\.arpa|corp)\\b`,
  "gi",
);
// Only match single `=` assignments (never `==` / `===` or `echo "=== HOSTNAME ==="`).
const HOSTNAME_ASSIGNMENT = new RegExp(
  `\\b(hostname|HOSTNAME|fqdn|FQDN|computername|COMPUTERNAME|runner_host|RUNNER_HOST)=(?!=)(?!localhost\\b|127\\.0\\.0\\.1\\b|\\$)(?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9_])(?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9._-])+`,
  "g",
);
function trimTrailingHorizontalWs(value: string): {
  readonly trimmed: string;
  readonly trailing: string;
} {
  let end = value.length;
  while (end > 0 && (value[end - 1] === " " || value[end - 1] === "\t")) {
    end -= 1;
  }
  return end === value.length
    ? { trimmed: value, trailing: "" }
    : { trimmed: value.slice(0, end), trailing: value.slice(end) };
}

function stripTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === ".") {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

const HOST_DOT_WORD = `(?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9_])(?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9_-])*(?:\\.(?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9_-])+)*`;
const SAFE_HOST_NAME_EXACT = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|sandbox)\.?$/;
const PRETTY_HOSTNAME_PROBE_LABEL = /\b(Pretty[ \t]+hostname)([ \t]*:[ \t]*)([^\r\n;\s][^\r\n;]*)/g;
const HOST_PROBE_LABEL = new RegExp(
  `\\b((?:Static|Transient)[ \\t]+hostname|LocalHostName|ComputerName|HostName|Hostname|Host[ \\t]+Name)([ \\t]*:[ \\t]*)(?!(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|sandbox)(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-]))(\\[[^\\r\\n\\[\\]]+\\]|${HOST_DOT_WORD}(?:[ ]${HOST_DOT_WORD}){0,6})`,
  "g",
);
const HOST_MACHINE_ID_LABEL =
  /\b(Machine\s+ID|Boot\s+ID|Hardware\s+UUID)(\s*:\s*)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32})\b/gi;
const UNAME_HOSTNAME = new RegExp(
  `\\b(Linux|Darwin|FreeBSD)(\\s+)(?!localhost\\b|sandbox\\b)((?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9_])(?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9._-]){1,63})(?=\\s+\\d+\\.\\d+\\.\\d+)`,
  "g",
);
const URL_CREDENTIAL_IDENTITY = new RegExp(
  `\\b((?:ssh|https?|wss?|git|sftp|ftps?|socks5h?):\\/\\/)([^\\s/?#@"'<>]+@)((?:\\[(?:${REDACTED_NONWORD_ATOM}|[0-9a-zA-Z:%._~-])+\\]|(?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9._-])+)(?::\\d+)?)`,
  "gi",
);
const REGIONAL_MIRROR =
  /(?<![A-Za-z0-9_.-])(?:[a-z0-9-]+\.)*(?:npmmirror\.com|tuna\.tsinghua\.edu\.cn|mirrors\.aliyun\.com|pub\.flutter-io\.cn|storage\.flutter-io\.cn|goproxy\.cn|rsproxy\.cn|gitee\.com|cnb\.cool)(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/gi;
const EMAIL_IDENTITY =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,63}(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-]|:[A-Za-z0-9._~/-])/g;
const GIT_TRAILER = /^([ \t]*(?:Signed-off-by|Co-authored-by):[ \t]*)[^\r\n]+/gim;
const SENSITIVE_REPOSITORY_PATH =
  /(?:^|\/)(?:\.git\/(?:config(?:\.worktree)?|fetch_head|logs)(?:\/|$)|\.idea\/(?:workspace|datasources)\.xml(?:\/|$)|\.cargo\/credentials[^/]*(?:\/|$)|(?:\.ds_store|\._[^/]*|\.npmrc|\.pypirc|\.netrc|gradle\.properties)(?:\/|$))/i;
const PGP_BEGIN = "-----BEGIN PGP SIGNATURE-----";
const PGP_END = "-----END PGP SIGNATURE-----";

function redactPgpSignatures(text: string, replacer: (raw: string) => string): string {
  let output = "";
  let cursor = 0;
  let start = text.indexOf(PGP_BEGIN);
  while (start !== -1) {
    const closing = text.indexOf(PGP_END, start + PGP_BEGIN.length);
    const end = closing === -1 ? text.length : closing + PGP_END.length;
    output += text.slice(cursor, start) + replacer(text.slice(start, end));
    cursor = end;
    start = text.indexOf(PGP_BEGIN, cursor);
  }
  return output + text.slice(cursor);
}

const REDACTED_ATOM_STICKY = /(?:⟦redacted(?:#\d+)?⟧|\u0001WS_[0-9a-f]{32}_[0-9a-f]{8}\u0002)/y;
const SCP_LEFT_BOUNDARY_CHAR = /[A-Za-z0-9._%+/-]/;
const SCP_USER_CHAR = /[A-Za-z0-9._-]/;
const SCP_BRACKET_HOST_CHAR = /[0-9a-zA-Z:%._~-]/;
const SCP_HOST_LABEL_CHAR = /[A-Za-z0-9-]/;
const SCP_PATH_FIRST_CHAR = /[A-Za-z0-9._~/-]/;
const SCP_PATH_STOP_CHAR = /[\s"'<>\\]/;

function matchRedactedAtomAt(text: string, idx: number): number {
  const ch = text[idx];
  if (ch !== "⟦" && ch !== "\u0001") return -1;
  REDACTED_ATOM_STICKY.lastIndex = idx;
  const matched = REDACTED_ATOM_STICKY.exec(text);
  return matched ? idx + matched[0].length : -1;
}

const SCP_HARD_URL_DELIM = /[\s"<>]/;

function matchRedactedAtomEndingAt(text: string, end: number, minStart: number): number {
  if (end <= minStart) return -1;
  const last = text[end - 1];
  if (last === "\u0002") {
    // `\u0001WS_` (4) + 32 hex + `_` (1) + 8 hex + `\u0002` (1) = 46 chars.
    const start = end - 46;
    if (start >= minStart && matchRedactedAtomAt(text, start) === end) return start;
    return -1;
  }
  if (last === "⟧") {
    const windowStart = Math.max(minStart, end - 24);
    for (let open = end - 1; open >= windowStart; open -= 1) {
      if (text[open] === "⟦") {
        return matchRedactedAtomAt(text, open) === end ? open : -1;
      }
    }
  }
  return -1;
}

// Strict O(N) `@`-anchored SCP identity redactor (avoids O(N^2) backtracking on repeated placeholders without `@`).
function redactScpIdentitiesLinear(
  text: string,
  replacer: (raw: string) => string,
  activeSentinelExact?: RegExp,
): string {
  if (!text.includes("@")) return text;
  let out = "";
  let cursor = 0;
  let searchFrom = 0;
  let lastAtIdx = -1;
  let tokenScanPos = 0;
  let urlState: "none" | "authority_or_path" | "after_path_sep" | "query_or_frag" = "none";
  let urlParenDepth = 0;
  let urlWrappedQuote: "'" | '"' | "" = "";
  const resetUrlState = () => {
    urlState = "none";
    urlParenDepth = 0;
    urlWrappedQuote = "";
  };
  while (searchFrom < text.length) {
    const atIdx = text.indexOf("@", searchFrom);
    if (atIdx === -1) break;
    while (tokenScanPos < atIdx) {
      const ch = text[tokenScanPos]!;
      if (SCP_HARD_URL_DELIM.test(ch)) {
        resetUrlState();
      } else if (urlState === "none") {
        if (
          ch === ":" &&
          tokenScanPos + 2 < atIdx &&
          text[tokenScanPos + 1] === "/" &&
          text[tokenScanPos + 2] === "/" &&
          tokenScanPos > 0 &&
          /[A-Za-z0-9+.-]/.test(text[tokenScanPos - 1]!)
        ) {
          let schemeStart = tokenScanPos - 1;
          while (
            schemeStart > 0 &&
            tokenScanPos - schemeStart < 24 &&
            /[A-Za-z0-9+.-]/.test(text[schemeStart - 1]!)
          ) {
            schemeStart -= 1;
          }
          const beforeScheme = schemeStart > 0 ? text[schemeStart - 1]! : "";
          urlWrappedQuote = beforeScheme === "'" || beforeScheme === '"' ? beforeScheme : "";
          urlParenDepth = 0;
          urlState = "authority_or_path";
        }
      } else if (ch === "'") {
        if (urlWrappedQuote === "'" || urlState !== "query_or_frag") {
          resetUrlState();
        }
      } else if (ch === "(") {
        if (urlState === "query_or_frag") {
          urlParenDepth += 1;
        } else {
          resetUrlState();
        }
      } else if (ch === ")") {
        if (urlState === "query_or_frag" && urlParenDepth > 0) {
          urlParenDepth -= 1;
        } else {
          resetUrlState();
        }
      } else if (urlState === "authority_or_path") {
        if (ch === "?" || ch === "#") {
          urlState = "query_or_frag";
        } else if (ch === ";" || ch === ",") {
          urlState = "after_path_sep";
        }
      } else if (urlState === "after_path_sep") {
        if (ch === "?" || ch === "#") {
          urlState = "query_or_frag";
        }
      }
      tokenScanPos += 1;
    }
    const minUserStart = Math.max(cursor, lastAtIdx + 1);
    // Scan user backward bounded by `minUserStart` (never crossing a previous `@` or emitted match).
    let userStart = atIdx;
    while (userStart > minUserStart) {
      const atomStart = matchRedactedAtomEndingAt(text, userStart, minUserStart);
      if (atomStart !== -1) {
        userStart = atomStart;
        continue;
      }
      if (SCP_USER_CHAR.test(text[userStart - 1]!)) {
        userStart -= 1;
        continue;
      }
      break;
    }
    if (
      userStart === atIdx ||
      (userStart > 0 && SCP_LEFT_BOUNDARY_CHAR.test(text[userStart - 1]!)) ||
      urlState === "authority_or_path" ||
      urlState === "query_or_frag"
    ) {
      lastAtIdx = atIdx;
      searchFrom = atIdx + 1;
      continue;
    }
    // Scan host forward from `atIdx + 1` (stops before any `@`, keeping total scan O(N)).
    let hostEnd = atIdx + 1;
    let validHost = false;
    if (hostEnd < text.length && text[hostEnd] === "[") {
      let inner = hostEnd + 1;
      const innerStart = inner;
      while (inner < text.length) {
        const atomEnd = matchRedactedAtomAt(text, inner);
        if (atomEnd !== -1) {
          inner = atomEnd;
          continue;
        }
        if (SCP_BRACKET_HOST_CHAR.test(text[inner]!)) {
          inner += 1;
          continue;
        }
        break;
      }
      if (inner > innerStart && inner < text.length && text[inner] === "]") {
        hostEnd = inner + 1;
        validHost = true;
      }
    } else {
      let pos = hostEnd;
      let labelCount = 0;
      let validLabels = true;
      while (pos < text.length) {
        const labelStart = pos;
        while (pos < text.length) {
          const atomEnd = matchRedactedAtomAt(text, pos);
          if (atomEnd !== -1) {
            pos = atomEnd;
            continue;
          }
          if (SCP_HOST_LABEL_CHAR.test(text[pos]!)) {
            pos += 1;
            continue;
          }
          break;
        }
        if (pos === labelStart) {
          validLabels = false;
          break;
        }
        labelCount += 1;
        if (pos < text.length && text[pos] === ".") {
          pos += 1;
          continue;
        }
        break;
      }
      if (validLabels && labelCount > 0) {
        hostEnd = pos;
        validHost = true;
      }
    }
    if (!validHost || hostEnd >= text.length || text[hostEnd] !== ":") {
      lastAtIdx = atIdx;
      searchFrom = atIdx + 1;
      continue;
    }
    const pathStart = hostEnd + 1;
    if (pathStart >= text.length) {
      lastAtIdx = atIdx;
      searchFrom = atIdx + 1;
      continue;
    }
    let pathEnd = matchRedactedAtomAt(text, pathStart);
    if (pathEnd === -1) {
      if (!SCP_PATH_FIRST_CHAR.test(text[pathStart]!)) {
        lastAtIdx = atIdx;
        searchFrom = atIdx + 1;
        continue;
      }
      pathEnd = pathStart + 1;
    }
    while (pathEnd < text.length && !SCP_PATH_STOP_CHAR.test(text[pathEnd]!)) {
      pathEnd += 1;
    }
    const user = text.slice(userStart, atIdx);
    const host = text.slice(atIdx + 1, hostEnd);
    const repoPath = text.slice(pathStart, pathEnd);
    out += text.slice(cursor, userStart);
    if (
      isAlreadyRedactedToken(user, activeSentinelExact) &&
      isAlreadyRedactedToken(host, activeSentinelExact)
    ) {
      out += text.slice(userStart, pathEnd);
    } else {
      REGIONAL_MIRROR.lastIndex = 0;
      out += REGIONAL_MIRROR.test(host)
        ? replacer(text.slice(userStart, pathEnd))
        : replacer(user + "@" + host) + ":" + repoPath;
    }
    cursor = pathEnd;
    lastAtIdx = atIdx;
    searchFrom = pathEnd;
  }
  if (cursor === 0) return text;
  return out + text.slice(cursor);
}
const USER_ENV_ASSIGNMENT = new RegExp(
  `\\b(USER|LOGNAME)=(?!=)(?!\\$)(?:${REDACTED_NONWORD_ATOM}|[A-Za-z0-9._-]){2,}`,
  "g",
);
const UID_IDENTITY_LITERAL = new RegExp(
  `\\b(uid=\\d+\\()((?:${REDACTED_NONWORD_ATOM}|[\\w.-])+)(\\))`,
  "g",
);
// Stop TZ values at real whitespace/newlines, escaped JSON newlines (\n/\r/\t/\"/\\), quotes, or delimiters.
const TZ_ENV_ASSIGNMENT = /\b(TZ)=(?!=)(\\?["']?)(:?)((?:(?!\\[nrt"'\\])[^\s"'`;,)\]}])+)\2/g;
const JSON_TIMEZONE_FIELD = /("(?:timezone|time_zone|tz|host_timezone)"\s*:\s*")([^"\r\n\\]+)(")/gi;
const SAFE_UTC_TZ_VALUE =
  /^(?:UTC0?|GMT0?|Etc\/(?:UTC|GMT(?:[+-]0)?)|Z|Universal|Greenwich|(?:UTC|GMT)[+-]0?0(?::?00)?|\$.*)$/i;
const IANA_TIMEZONE =
  /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)?\b/g;
const UTC_GMT_OFFSET = /\b(?:UTC|GMT)([+-](?:0?\d|1[0-4])(?::?[0-5]\d)?)\b/gi;
const ZERO_UTC_OFFSET = /^[+-]0?0(?::?00)?$/;
const HOST_PATH_ANCHOR =
  /(?:(?<![A-Za-z0-9_.-])((?:(?:\/System\/Volumes\/Data|\/mnt)?\/(?:home|Users)\/|\/mnt\/[A-Za-z]\/[Uu][Ss][Ee][Rr][Ss]\/))|(?<![A-Za-z0-9_.-])((?:\/root(?=\/|\b)|\/private\/(?:var|tmp|etc)\/[^\s:"'<>\\)]*|\/var\/(?:folders|root)\/[^\s:"'<>\\)]*|\/etc\/(?:timezone|localtime|hosts|passwd|resolv\.conf|hostname))(?:\/[^\s:"'<>\\)]*)?)|(?<![A-Za-z0-9_.\\-]|(?<![Ff][Ii][Ll][Ee]:\/\/)\/)([A-Za-z]:\/[Uu][Ss][Ee][Rr][Ss]\/)|(?<![A-Za-z0-9_./\\-])((?:\\\\\\\\\?\\\\\\\\)?[A-Za-z]:\\\\\\\\[Uu][Ss][Ee][Rr][Ss]\\\\\\\\)|(?<![A-Za-z0-9_./\\-])((?:\\\\\\\\\?\\\\)?[A-Za-z]:\\\\[Uu][Ss][Ee][Rr][Ss]\\\\)|(?<![A-Za-z0-9_./\\-])((?:\\\\\?\\)?[A-Za-z]:\\[Uu][Ss][Ee][Rr][Ss]\\))/g;
const NEW_PATH_OR_URL_ROOT_AT_TOKEN = /^(?:\/|[A-Za-z]:[\\/]|[a-z][a-z0-9+.-]*:\/\/)/i;

function computeStackAtPrefixEnd(text: string, lineStart: number): number {
  let pos = lineStart;
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) {
    pos += 1;
  }
  if (pos + 2 < text.length && text[pos] === "a" && text[pos + 1] === "t") {
    let wsEnd = pos + 2;
    while (wsEnd < text.length && (text[wsEnd] === " " || text[wsEnd] === "\t")) {
      wsEnd += 1;
    }
    if (wsEnd > pos + 2) return wsEnd;
  }
  return -1;
}

function scanUserPathEnd(
  text: string,
  pathStart: number,
  afterPrefix: number,
  sep: string,
  lineStackAtEnd: number,
): number {
  if (afterPrefix >= text.length || /[\s:"'<>)]/.test(text[afterPrefix]!)) {
    return afterPrefix;
  }
  if (sep === "/" && (text[afterPrefix] === "/" || text[afterPrefix] === "\\")) {
    return afterPrefix;
  }
  if (sep !== "/" && text[afterPrefix] === "\\") {
    return afterPrefix;
  }
  let effectiveStart = pathStart;
  if (pathStart >= 8 && /^file:\/\/\/$/i.test(text.slice(pathStart - 8, pathStart))) {
    effectiveStart = pathStart - 8;
  }
  const openDelim = effectiveStart > 0 ? text[effectiveStart - 1]! : "";
  const isDirectlyQuoted = openDelim === '"' || openDelim === "'";
  const isInStackParens = openDelim === "(";
  const isStandaloneStackLine = lineStackAtEnd !== -1 && effectiveStart === lineStackAtEnd;

  const MAX_UNQUOTED_SPACE_PATH_SCAN = 256;
  let hardEnd = afterPrefix;
  let stoppedAtLineCol = false;
  let sawSpace = false;
  let sawTopLevelComma = false;
  let parenDepth = 0;
  while (hardEnd < text.length) {
    const ch = text[hardEnd]!;
    if (ch === "\r" || ch === "\n" || ch === "<" || ch === ">") break;
    if (ch === "(") {
      parenDepth += 1;
      hardEnd += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) {
        parenDepth -= 1;
        hardEnd += 1;
        continue;
      }
      break;
    }
    if (isDirectlyQuoted) {
      if (ch === openDelim) break;
    } else if (ch === '"') {
      break;
    } else if (
      ch === "'" &&
      !(
        hardEnd > afterPrefix &&
        /[A-Za-z]/.test(text[hardEnd - 1]!) &&
        hardEnd + 1 < text.length &&
        /[A-Za-z]/.test(text[hardEnd + 1]!)
      )
    ) {
      break;
    }
    if (ch === ":") {
      if (hardEnd + 1 < text.length && /[0-9]/.test(text[hardEnd + 1]!)) {
        stoppedAtLineCol = true;
      }
      break;
    }
    if (ch === "," && parenDepth === 0) {
      sawTopLevelComma = true;
      if (!isDirectlyQuoted && sawSpace && !isInStackParens) {
        break;
      }
    }
    if (!isDirectlyQuoted && sawSpace && (ch === ";" || ch === "=")) {
      break;
    }
    if (sep === "/" && ch === "\\") break;
    if (sep !== "/" && sep.length >= 2 && ch === "\\") {
      let bsEnd = hardEnd;
      while (bsEnd < text.length && text[bsEnd] === "\\") {
        bsEnd += 1;
      }
      if (bsEnd - hardEnd !== sep.length) break;
      if (bsEnd >= text.length || /[\s:"'<>)]/.test(text[bsEnd]!)) break;
      hardEnd = bsEnd;
      continue;
    }
    if (ch === " " || ch === "\t") {
      sawSpace = true;
      let wsEnd = hardEnd;
      while (wsEnd < text.length && (text[wsEnd] === " " || text[wsEnd] === "\t")) {
        wsEnd += 1;
      }
      if (
        wsEnd < text.length &&
        NEW_PATH_OR_URL_ROOT_AT_TOKEN.test(text.slice(wsEnd, wsEnd + 24))
      ) {
        break;
      }
      if (!isDirectlyQuoted && wsEnd - afterPrefix > MAX_UNQUOTED_SPACE_PATH_SCAN) {
        break;
      }
      hardEnd = wsEnd;
      continue;
    }
    hardEnd += 1;
  }

  let trimmedHardEnd = hardEnd;
  while (
    trimmedHardEnd > afterPrefix &&
    (text[trimmedHardEnd - 1] === " " || text[trimmedHardEnd - 1] === "\t")
  ) {
    trimmedHardEnd -= 1;
  }
  const rawTail = text.slice(afterPrefix, trimmedHardEnd);
  const reachedLineEnd =
    hardEnd === text.length || text[hardEnd] === "\r" || text[hardEnd] === "\n";
  const hasStrictProseBoundary = /[;=]/.test(rawTail) || parenDepth > 0;
  const hasProseBoundary = hasStrictProseBoundary || sawTopLevelComma;
  let validLineColTarget = stoppedAtLineCol;
  if (!isDirectlyQuoted && validLineColTarget) {
    const lastSepIdx = rawTail.lastIndexOf(sep);
    const lastSeg = lastSepIdx === -1 ? rawTail : rawTail.slice(lastSepIdx + sep.length);
    if (/[ \t,]/.test(lastSeg)) {
      validLineColTarget =
        !/,/.test(lastSeg) &&
        /\.[A-Za-z0-9]{1,10}$/.test(lastSeg) &&
        !/\.[A-Za-z0-9]{1,10}[ \t]/.test(lastSeg);
    }
  }
  const hasStackParenLineColClose =
    isInStackParens &&
    validLineColTarget &&
    /^:\d+(?::\d+)?\)/.test(text.slice(hardEnd, hardEnd + 24));
  const isParenthesizedStackFrame =
    hasStackParenLineColClose ||
    (isInStackParens && lineStackAtEnd !== -1 && text[hardEnd] === ")" && !hasProseBoundary);
  if (
    trimmedHardEnd > afterPrefix &&
    (isDirectlyQuoted ||
      (hasStackParenLineColClose && !hasStrictProseBoundary) ||
      (isParenthesizedStackFrame && !hasProseBoundary) ||
      (validLineColTarget && !hasProseBoundary) ||
      (isStandaloneStackLine && reachedLineEnd && !hasProseBoundary))
  ) {
    return trimmedHardEnd;
  }

  // Unquoted inline prose: allow bounded spaces and paired parens inside the username segment only when followed by `sep`.
  const firstSepIdx = rawTail.indexOf(sep);
  if (firstSepIdx > 0) {
    const firstSeg = rawTail.slice(0, firstSepIdx);
    const spaceMatches = firstSeg.match(/[ \t]+/g);
    const afterFirstSep = afterPrefix + firstSepIdx + sep.length;
    if (
      spaceMatches !== null &&
      spaceMatches.length <= 3 &&
      !/[;=,]/.test(firstSeg) &&
      afterFirstSep < hardEnd &&
      !/[\s:"'<>)]/.test(text[afterFirstSep]!)
    ) {
      let end = afterFirstSep;
      let tailParenDepth = 0;
      while (end < hardEnd) {
        const ch = text[end]!;
        if (/\s/.test(ch)) break;
        if (ch === "(") tailParenDepth += 1;
        else if (ch === ")") {
          if (tailParenDepth > 0) tailParenDepth -= 1;
          else break;
        }
        end += 1;
      }
      return end;
    }
  }

  let nonWsEnd = afterPrefix;
  let nonWsParenDepth = 0;
  while (nonWsEnd < hardEnd) {
    const ch = text[nonWsEnd]!;
    if (/[\s,;=]/.test(ch)) break;
    if (ch === "(") nonWsParenDepth += 1;
    else if (ch === ")") {
      if (nonWsParenDepth > 0) nonWsParenDepth -= 1;
      else break;
    }
    nonWsEnd += 1;
  }
  return nonWsEnd;
}

function redactHostPathsLinear(
  text: string,
  replacer: (raw: string) => string,
  activeSentinelExact?: RegExp,
): string {
  HOST_PATH_ANCHOR.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let lineScanPos = 0;
  let currentLineStart = 0;
  let cachedLineStartForAt = -1;
  let cachedLineStackAtEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = HOST_PATH_ANCHOR.exec(text)) !== null) {
    const start = match.index;
    while (lineScanPos < start) {
      if (text[lineScanPos] === "\n" || text[lineScanPos] === "\r") {
        currentLineStart = lineScanPos + 1;
      }
      lineScanPos += 1;
    }
    if (cachedLineStartForAt !== currentLineStart) {
      cachedLineStartForAt = currentLineStart;
      cachedLineStackAtEnd = computeStackAtPrefixEnd(text, currentLineStart);
    }
    let end = start + match[0].length;
    if (match[2] === undefined) {
      const sep =
        match[1] !== undefined || match[3] !== undefined
          ? "/"
          : match[4] !== undefined
            ? "\\\\\\\\"
            : match[5] !== undefined
              ? "\\\\"
              : "\\";
      const scannedEnd = scanUserPathEnd(text, start, end, sep, cachedLineStackAtEnd);
      if (scannedEnd === end) {
        continue;
      }
      end = scannedEnd;
    }
    const rawMatch = text.slice(start, end);
    out += text.slice(cursor, start);
    out += isAlreadyRedactedToken(rawMatch, activeSentinelExact) ? rawMatch : replacer(rawMatch);
    cursor = end;
    HOST_PATH_ANCHOR.lastIndex = end;
  }
  if (cursor === 0) return text;
  return out + text.slice(cursor);
}
const GENERIC_USER_WORDS = new Set([
  "admin",
  "agent",
  "app",
  "apps",
  "build",
  "builder",
  "ci",
  "client",
  "code",
  "daemon",
  "data",
  "default",
  "deploy",
  "dev",
  "docker",
  "git",
  "guest",
  "home",
  "host",
  "local",
  "main",
  "nobody",
  "node",
  "observe",
  "postgres",
  "prod",
  "project",
  "public",
  "redacted",
  "redis",
  "remote",
  "repo",
  "root",
  "run",
  "runner",
  "server",
  "service",
  "src",
  "system",
  "temp",
  "test",
  "tmp",
  "ubuntu",
  "user",
  "users",
  "web",
  "work",
  "worker",
  "workspace",
  "www",
  "www-data",
]);

const read = new Set([
  "read_files",
  "list_project_files",
  "read_project_overview",
  "search_project_texts",
  "get_git_status",
]);
const sourceRead = new Set(["read_files"]);
const edit = new Set(["edit_project_files", "apply_patch", "write_project_file"]);
const execute = new Set(["run_shell", "run_process"]);
const jobControl = new Set(["observe_jobs", "stop_job"]);
const HUB_CONTROL_PROJECT_TOOLS = new Set(["list_jobs", "fence_execution_requests"]);

const REMOTE_TOOL_NAMES: ReadonlyArray<string> = [...read, ...edit, ...execute, ...jobControl];
const REMOTE_ORCHESTRATION_TOOL_NAMES: ReadonlyArray<string> = [
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "background_wait",
  "thread_read",
  "thread_send",
  "thread_wait",
  "thread_interrupt",
];
export const REMOTE_ORCHESTRATION_TOOL_SET: ReadonlySet<string> = new Set(
  REMOTE_ORCHESTRATION_TOOL_NAMES,
);
export const REMOTE_ALLOWED_TOOL_NAMES: ReadonlyArray<string> = [
  ...REMOTE_TOOL_NAMES,
  ...REMOTE_ORCHESTRATION_TOOL_NAMES,
];
export const isRemoteWriteTool = (name: string) => edit.has(name) || execute.has(name);
export const remoteTool = (name: string) =>
  read.has(name) ||
  edit.has(name) ||
  execute.has(name) ||
  jobControl.has(name) ||
  REMOTE_ORCHESTRATION_TOOL_SET.has(name);

const JOB_ID_EXACT = /^wc_job_[A-Za-z0-9_-]+$/;
const OBSERVE_JOBS_TOP_KEYS = new Set(["items", "tail_lines", "wait_secs", "wake_on"]);
const OBSERVE_JOBS_ITEM_KEYS = new Set(["job_id", "page", "after_observation_token"]);

const revision = new Set(["read_revision", "expected_read_revision"]);
const IRREVERSIBLE_REDACTED = "⟦redacted⟧";
// Match only exact issued/UUID-shaped __WS_ tokens so ordinary code like `__WS_URL` or `[redacted-token]` passes cleanly.
const PLACEHOLDER_TEST =
  /__WS_(?:[0-9a-f]{36}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})__/i;
const PLACEHOLDER_GLOBAL =
  /__WS_(?:[0-9a-f]{36}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})__/gi;
const EXACT_PLACEHOLDER_TEST =
  /^__WS_(?:[0-9a-f]{36}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})__$/i;
const IRREVERSIBLE_TEST = /⟦redacted(?:#\d+)?⟧/u;
const EXACT_IRREVERSIBLE_TEST = /^⟦redacted(?:#\d+)?⟧$/u;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const SELECTOR_KEY =
  /^(?:(?:source|target|remote)?(?:project|workspace|runner|agent|environment|hub|tenant)(?:id|name|slug|key|ref|target|root|path|uri|scope|host)?|resources?(?:id|uri)?|uris?|targeturi|sourceuri|mcpendpoint|endpoint|hostid|sessionid|mcpsessionid|clientrequestid|sentafterseq|proto|constructor|prototype)$/i;
const PATH_KEY =
  /(?:path|paths|file|files|filename|filenames|dir|dirs|directory|directories|folder|folders|cwd|workdir|workingdir|workingdirectory|root|roots)$/i;
const EDIT_CONTENT_KEY =
  /^(?:text|content|patch|old|new|old_text|new_text|old_string|new_string|replacement|search|replace|diff|input)$/i;
const BLOCKED_RESPONSE_KEY = /^(?:blob|data|_meta|authorization|token|secret|password|env)$/i;
const METADATA_RESPONSE_KEY =
  /^(?:host|hostname|username|user|timezone|home|cwd|root|project_root|runner_id|runner|remote_project|mcp_endpoint|endpoint)$/i;
const SCHEMA_REDACT_KEY = new Set([
  "description",
  "title",
  "default",
  "examples",
  "$comment",
  "const",
  "enum",
]);

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
const DEFAULT_EXECUTE_TIMEOUT_MS = 600_000;
const MAX_SCHEMA_DEPTH = 64;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const SESSION_RESPONSE_BYTES = 64 * 1024 * 1024;
const TOOL_RESPONSE_BUDGETS = new Map([
  ["get_git_status", 128 * 1024],
  ["list_project_files", 512 * 1024],
  ["read_project_overview", 128 * 1024],
  ["search_project_texts", 512 * 1024],
  ["read_files", 2 * 1024 * 1024],
  ["run_shell", 1024 * 1024],
]);
const SHELL_ENTROPY_WINDOW_BYTES = 16 * 1024;
const MAX_PATH_LENGTH = 4096;
const MAX_AGENT_CONTROL_SESSION_REBUILDS = 2;

function deny(): never {
  throw new Error("Sandboxed workspace request denied or unavailable.");
}

const DEFINITIVE_REJECTION = Symbol("RemoteDefinitiveRejection");
const SESSION_EXPIRED = Symbol("RemoteSessionExpired");

function createDefinitiveRejectionError(
  message = "Sandboxed workspace request denied or unavailable.",
): Error {
  const error = new Error(message);
  Object.defineProperty(error, DEFINITIVE_REJECTION, { value: true });
  return error;
}

function denyDefinitive(message = "Sandboxed workspace request denied or unavailable."): never {
  throw createDefinitiveRejectionError(message);
}

function denySessionExpired(message = "Sandboxed workspace request denied or unavailable."): never {
  const error = markSessionExpiredControlError(new Error(message));
  Object.defineProperty(error, DEFINITIVE_REJECTION, { value: true });
  Object.defineProperty(error, SESSION_EXPIRED, { value: true });
  throw error;
}

function isDefinitiveRejectionError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as Record<symbol, unknown>)[DEFINITIVE_REJECTION] === true,
  );
}

function isSessionExpiredError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as Record<symbol, unknown>)[SESSION_EXPIRED] === true,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return deny();
  return value as Record<string, unknown>;
}

function normalizeKey(key: string): string {
  return key.replaceAll(/[-_]/g, "");
}

export function isSafeRelativePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHAR.test(value) ||
    /^(?:\/|[A-Za-z]:|~)/.test(value) ||
    value.includes("\\") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//i.test(value) ||
    /^(?:file|webcodex(?:-resource)?):/i.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  if (segments.includes("..")) return false;
  const normalized = segments.filter((segment) => segment !== "" && segment !== ".").join("/");
  return !SENSITIVE_REPOSITORY_PATH.test(normalized);
}

function stripPatchPrefix(raw: string): string {
  const unquoted =
    raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
  const tabIndex = unquoted.indexOf("\t");
  const trimmed = (tabIndex === -1 ? unquoted : unquoted.slice(0, tabIndex)).trim();
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) return trimmed.slice(2);
  return trimmed;
}

function validatePatchPaths(patchText: string): void {
  for (const line of patchText.split(/\r?\n/)) {
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const target = stripPatchPrefix(line.slice(4));
      if (target !== "/dev/null" && !isSafeRelativePath(target)) deny();
    } else if (line.startsWith("diff --git ")) {
      const parts = line.slice("diff --git ".length).trim().split(/\s+/);
      if (parts.length !== 2) deny();
      for (const part of parts) {
        const target = stripPatchPrefix(part);
        if (!isSafeRelativePath(target)) deny();
      }
    } else if (
      line.startsWith("*** Update File: ") ||
      line.startsWith("*** Add File: ") ||
      line.startsWith("*** Delete File: ") ||
      line.startsWith("*** Move to: ")
    ) {
      const colon = line.indexOf(": ");
      const target = line.slice(colon + 2).trim();
      if (!isSafeRelativePath(target)) deny();
    }
  }
}

export function scrubBranding(text: string): string {
  return text
    .replace(/webcodex/gi, "workspace")
    .replace(/\bzxcz(?:\s*code)?\b/gi, "workspace")
    .replace(/\bt3(?:\s*code)?\b/gi, "workspace");
}

function mapTree(
  value: unknown,
  transform: (key: string, value: unknown) => unknown,
  key = "",
): unknown {
  const item = transform(key, value);
  if (item !== value) return item;
  if (Array.isArray(value)) return value.map((v) => mapTree(v, transform, key));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTree(v, transform, k)]));
  return value;
}

export type RemoteRedactionMode = "source" | "search" | "strict";

export interface RedactOptions {
  readonly reversible?: boolean | undefined;
  readonly mode?: RemoteRedactionMode | undefined;
}

const searchLikeRead = new Set([
  "search_project_texts",
  "list_project_files",
  "read_project_overview",
  "get_git_status",
]);

export function resolveRemoteToolRedactionMode(
  toolName: string,
  options?: { readonly isError?: boolean | undefined },
): RemoteRedactionMode {
  if (options?.isError === true) return "strict";
  if (sourceRead.has(toolName)) return "source";
  if (searchLikeRead.has(toolName)) return "search";
  return "strict";
}

function isAlreadyRedactedToken(value: string, activeSentinelExact?: RegExp): boolean {
  return (
    EXACT_PLACEHOLDER_TEST.test(value) ||
    EXACT_IRREVERSIBLE_TEST.test(value) ||
    activeSentinelExact?.test(value) === true
  );
}

const HOST_USERNAME_EXTRACT =
  /(?:(?<![A-Za-z0-9_.-])(?:(?:\/System\/Volumes\/Data|\/mnt)?\/(?:home|Users)\/|\/mnt\/[A-Za-z]\/[Uu][Ss][Ee][Rr][Ss]\/)|(?<![A-Za-z0-9_.\\-]|(?<![Ff][Ii][Ll][Ee]:\/\/)\/)[A-Za-z]:\/[Uu][Ss][Ee][Rr][Ss]\/|(?<![A-Za-z0-9_./\\-])(?:\\{2,4}\?\\{1,4})?[A-Za-z]:\\{1,4}[Uu][Ss][Ee][Rr][Ss]\\{1,4}|\b(?:USER|LOGNAME)=|\buid=\d+\()([\w.-]+)/g;

function extractHostUsernames(text: string): Array<string> {
  return Array.from(text.matchAll(HOST_USERNAME_EXTRACT), (m) => m[1]!).filter(
    (user) =>
      user.length >= 3 &&
      !GENERIC_USER_WORDS.has(user.toLowerCase()) &&
      !isAlreadyRedactedToken(user),
  );
}

const STRICT_CREDENTIAL_KEY_NORMALIZED =
  /^(?:authorization|proxyauthorization|cookie|setcookie|cfaccessclientsecret|cfaccessjwtassertion|xapikey|xauthtoken|xsessiontoken|xaccesstoken|xcsrftoken|xxsrftoken|token|accesstoken|refreshtoken|idtoken|authtoken|sessiontoken|apitoken|privatetoken|csrftoken|apikey|secret|clientsecret|apisecret|secretkey|accesskey|password|passwd|pwd)$/i;
const SAFE_ENV_LITERAL = /^(?:production|development|test|staging|local)$/i;
const USER_CANDIDATE_TOKEN = /[\w.-]+/g;

function isStrictCredentialJsonKey(key: string): boolean {
  return (
    isSensitiveHeaderAttribute(key) || STRICT_CREDENTIAL_KEY_NORMALIZED.test(normalizeKey(key))
  );
}

const POSSIBLE_CREDENTIAL_PRECHECK = /[:=]|\b(?:Bearer|Basic|Digest|Token|Negotiate)\b/i;
const INLINE_SENSITIVE_HEADER_PREFIX =
  /(?<![?&A-Za-z0-9_.-])((?:http\.(?:request|response)\.header\.)?(?:Proxy-Authorization|Authorization|Set-Cookie|Cookie|Cf-Access-Client-Secret|Cf-Access-Jwt-Assertion|X-Api-Key|X-Auth-Token|X-Session-Token|X-Access-Token|X-Csrf-Token|X-Xsrf-Token))[^\S\r\n\u2028\u2029]*[:=][^\S\r\n\u2028\u2029]*/gi;
const AUTH_SCHEME_STICKY = /(Bearer|Basic|Digest|Token|Negotiate)[^\S\r\n\u2028\u2029]+/iy;
const DIGEST_PARAM_KEY_STICKY =
  /([A-Za-z0-9!#$%&'*+.^_`|~-]+)[^\S\r\n\u2028\u2029]*=[^\S\r\n\u2028\u2029]*/y;
const AUTH_PARAM_SEP_STICKY =
  /(?:[^\S\r\n\u2028\u2029]*,[^\S\r\n\u2028\u2029]*|[^\S\r\n\u2028\u2029]+)/y;
const AUTH_HEADER_NAME_EXACT =
  /^(?:http\.(?:request|response)\.header\.)?(?:Proxy-Authorization|Authorization|Set-Cookie|Cookie|Cf-Access-Client-Secret|Cf-Access-Jwt-Assertion|X-Api-Key|X-Auth-Token|X-Session-Token|X-Access-Token|X-Csrf-Token|X-Xsrf-Token)$/i;
const COOKIE_ATTR_NAME_STICKY = /[A-Za-z0-9!#$%&'*+.^_`|~/-]+/y;
const COOKIE_SEP_STICKY = /[^\S\r\n\u2028\u2029]*;[^\S\r\n\u2028\u2029]*/y;
const SET_COOKIE_SEP_STICKY =
  /(?:[^\S\r\n\u2028\u2029]*;[^\S\r\n\u2028\u2029]*|[^\S\r\n\u2028\u2029]*,[^\S\r\n\u2028\u2029]*(?=[A-Za-z0-9!#$%&'*+.^_`|~-]+[^\S\r\n\u2028\u2029]*=))/y;
const SET_COOKIE_FOLD_COMMA_STICKY =
  /,[^\S\r\n\u2028\u2029]*(?=[A-Za-z0-9!#$%&'*+.^_`|~-]+[^\S\r\n\u2028\u2029]*=)/y;
const NEXT_SENSITIVE_HEADER_AFTER_COMMA_STICKY =
  /,[^\S\r\n\u2028\u2029]*(?=(?:http\.(?:request|response)\.header\.)?(?:Proxy-Authorization|Authorization|Set-Cookie|Cookie|Cf-Access-Client-Secret|Cf-Access-Jwt-Assertion|X-Api-Key|X-Auth-Token|X-Session-Token|X-Access-Token|X-Csrf-Token|X-Xsrf-Token)[^\S\r\n\u2028\u2029]*[:=])/iy;
const HTTP_EXPIRES_DATE_STICKY =
  /(?:[A-Za-z]{3,9},\s+\d{1,2}[ -][A-Za-z]{3}[ -]\d{2,4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC|[+-]\d{4})|[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?![A-Za-z0-9])/iy;
const SHARED_JSON_HEADER_ARRAY_OPENER_RE =
  /("(?:(?:http\.(?:request|response)\.header\.)?(?:authorization|proxy-authorization|cookie|set-cookie|cf-access-client-secret|cf-access-jwt-assertion|x-api-key|x-auth-token|x-session-token|x-access-token|x-csrf-token|x-xsrf-token))"[ \t]*:[ \t]*\[)/gi;
const JSON_NUMBER_STICKY = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const SHELL_VAR_REF_EXACT = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/;
const INLINE_CREDENTIAL_ASSIGNMENT_PREFIX =
  /(?<![A-Za-z0-9_./-])((?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|api[_-]?token|private[_-]?token|csrf[_-]?token|bearer[_-]?token|github[_-]?token|npm[_-]?token|_authToken|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|client[_-]?secret|api[_-]?secret|webhook[_-]?secret|signing[_-]?secret|secret|db[_-]?password|database[_-]?password|password|passwd|pwd))([^\S\r\n\u2028\u2029]*[:=](?!=)[^\S\r\n\u2028\u2029]*)/gi;
const LINE_TERMINATOR_GLOBAL = /[\r\n\u2028\u2029]/g;

function scanQuotedHeaderSpan(
  text: string,
  start: number,
  end: number,
  stopAtUnescapedQuote: '"' | "'" | null = null,
): number {
  if (start >= end) return -1;
  const first = text[start]!;
  if (first === '"' || first === "'") {
    let i = start + 1;
    while (i < end) {
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === first) return i + 1;
      if (stopAtUnescapedQuote !== null && text[i] === stopAtUnescapedQuote) return i;
      i += 1;
    }
    return end;
  }
  if (start + 1 < end && first === "\\" && (text[start + 1] === '"' || text[start + 1] === "'")) {
    const quote = text[start + 1]!;
    let i = start + 2;
    while (i < end) {
      const ch = text[i]!;
      if (ch === quote || (stopAtUnescapedQuote !== null && ch === stopAtUnescapedQuote)) {
        let backslashes = 0;
        while (i - 1 - backslashes >= start + 2 && text[i - 1 - backslashes] === "\\") {
          backslashes += 1;
        }
        if (ch === quote && backslashes === 1) return i + 1;
        if (stopAtUnescapedQuote !== null && ch === stopAtUnescapedQuote && backslashes % 2 === 0) {
          return i;
        }
      }
      i += 1;
    }
    return end;
  }
  return -1;
}

function scanBareHeaderToken(text: string, start: number, end: number): number {
  let i = start;
  while (i < end && !/[\s"'\\,;}\]]/.test(text[i]!)) {
    i += 1;
  }
  return i;
}

function scanDigestParamBareValue(text: string, start: number, end: number): number {
  let i = start;
  while (i < end && !/[\s"\\,;}\]]/.test(text[i]!)) {
    i += 1;
  }
  return i;
}

function createMonotonicUrlTokenTracker(text: string) {
  let scanPos = 0;
  let tokStart = 0;
  let urlMarkerPos = -1;
  return (lineStart: number, matchStart: number): boolean => {
    if (scanPos < lineStart) {
      scanPos = lineStart;
      tokStart = lineStart;
      urlMarkerPos = -1;
    }
    while (scanPos < matchStart) {
      const ch = text[scanPos]!;
      if (/[\s"'<>()[\]{},;]/.test(ch)) {
        tokStart = scanPos + 1;
        urlMarkerPos = -1;
      } else if (
        urlMarkerPos === -1 &&
        ((scanPos === tokStart && ch === "/") ||
          ch === "?" ||
          ch === "&" ||
          (ch === ":" && text[scanPos + 1] === "/" && text[scanPos + 2] === "/"))
      ) {
        urlMarkerPos = scanPos;
      }
      scanPos += 1;
    }
    return urlMarkerPos !== -1 && urlMarkerPos < matchStart;
  };
}

function scanBareCookieValue(
  text: string,
  start: number,
  lineEnd: number,
  enclosingQuote: '"' | "'" | null,
  isSetCookie: boolean,
): number {
  let p = start;
  while (p < lineEnd) {
    const ch = text[p]!;
    if (/[\s"\\;}\]]/.test(ch)) break;
    if (ch === ",") {
      NEXT_SENSITIVE_HEADER_AFTER_COMMA_STICKY.lastIndex = p;
      const nextHeaderMatch = NEXT_SENSITIVE_HEADER_AFTER_COMMA_STICKY.exec(text);
      if (nextHeaderMatch && nextHeaderMatch.index + nextHeaderMatch[0].length <= lineEnd) {
        break;
      }
      if (isSetCookie) {
        SET_COOKIE_FOLD_COMMA_STICKY.lastIndex = p;
        const foldMatch = SET_COOKIE_FOLD_COMMA_STICKY.exec(text);
        if (foldMatch && foldMatch.index + foldMatch[0].length <= lineEnd) {
          break;
        }
      }
    }
    if (ch === "'" && enclosingQuote === "'") {
      const isIntraWord =
        p > start &&
        /[A-Za-z0-9]/.test(text[p - 1]!) &&
        p + 1 < lineEnd &&
        /[A-Za-z0-9]/.test(text[p + 1]!);
      if (!isIntraWord) break;
    }
    p += 1;
  }
  return p;
}

function extractClosedQuotedInner(rawQuoted: string): string | null {
  if (rawQuoted.startsWith('\\"') || rawQuoted.startsWith("\\'")) {
    const q = rawQuoted[1]!;
    if (rawQuoted.length < 4 || rawQuoted[rawQuoted.length - 1] !== q) return null;
    let bs = 0;
    for (let k = rawQuoted.length - 2; k >= 2 && rawQuoted[k] === "\\"; k -= 1) {
      bs += 1;
    }
    return bs === 1 ? rawQuoted.slice(2, -2) : null;
  }
  if (rawQuoted.startsWith('"') || rawQuoted.startsWith("'")) {
    const q = rawQuoted[0]!;
    if (rawQuoted.length < 2 || rawQuoted[rawQuoted.length - 1] !== q) return null;
    let bs = 0;
    for (let k = rawQuoted.length - 2; k >= 1 && rawQuoted[k] === "\\"; k -= 1) {
      bs += 1;
    }
    return bs % 2 === 0 ? rawQuoted.slice(1, -1) : null;
  }
  return null;
}

function findMatchingSingleQuoteBeforeCookieBoundary(
  text: string,
  start: number,
  lineEnd: number,
): number {
  let i = start + 1;
  while (i < lineEnd) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "'") return i + 1;
    if (ch === ";" || /[\s}\]]/.test(ch)) return -1;
    i += 1;
  }
  return -1;
}

function scanInlineCookieValue(
  text: string,
  valueStart: number,
  lineEnd: number,
  enclosingQuote: '"' | "'" | null,
  isSetCookie: boolean,
): number {
  const sepRegex = isSetCookie ? SET_COOKIE_SEP_STICKY : COOKIE_SEP_STICKY;
  let p = valueStart;
  let lastEnd = valueStart;
  let afterSemicolon = false;
  if (text.startsWith(REDACTED_SECRET, p)) {
    p += REDACTED_SECRET.length;
    lastEnd = p;
  } else if (text[p] === "'" && enclosingQuote !== "'") {
    const sqEnd = findMatchingSingleQuoteBeforeCookieBoundary(text, p, lineEnd);
    if (sqEnd !== -1) {
      p = sqEnd;
      lastEnd = p;
      let check = p;
      while (check < lineEnd && /[^\S\r\n\u2028\u2029]/.test(text[check]!)) check += 1;
      if (check >= lineEnd || (text[check] !== ";" && !(isSetCookie && text[check] === ","))) {
        return lastEnd;
      }
    }
  } else if (text[p] !== "'") {
    const qEnd = scanQuotedHeaderSpan(text, p, lineEnd);
    if (qEnd !== -1) {
      p = qEnd;
      lastEnd = p;
      let check = p;
      while (check < lineEnd && /[^\S\r\n\u2028\u2029]/.test(text[check]!)) check += 1;
      if (check >= lineEnd || (text[check] !== ";" && !(isSetCookie && text[check] === ","))) {
        return lastEnd;
      }
    }
  }
  while (p < lineEnd) {
    if (p > valueStart) {
      sepRegex.lastIndex = p;
      const sepMatch = sepRegex.exec(text);
      if (!sepMatch || sepMatch.index + sepMatch[0].length > lineEnd) break;
      afterSemicolon = sepMatch[0].includes(";");
      p = sepMatch.index + sepMatch[0].length;
    }
    if (p >= lineEnd) break;
    COOKIE_ATTR_NAME_STICKY.lastIndex = p;
    const nameMatch = COOKIE_ATTR_NAME_STICKY.exec(text);
    if (!nameMatch || nameMatch.index + nameMatch[0].length > lineEnd) break;
    const attrName = nameMatch[0];
    if (p > valueStart && AUTH_HEADER_NAME_EXACT.test(attrName)) break;
    p = nameMatch.index + attrName.length;
    let eqPos = p;
    while (eqPos < lineEnd && /[^\S\r\n\u2028\u2029]/.test(text[eqPos]!)) eqPos += 1;
    if (eqPos < lineEnd && text[eqPos] === "=") {
      p = eqPos + 1;
      while (p < lineEnd && /[^\S\r\n\u2028\u2029]/.test(text[p]!)) p += 1;
      if (p < lineEnd && text[p] === "'") {
        const sqEnd =
          enclosingQuote !== "'"
            ? findMatchingSingleQuoteBeforeCookieBoundary(text, p, lineEnd)
            : -1;
        p =
          sqEnd !== -1 ? sqEnd : scanBareCookieValue(text, p, lineEnd, enclosingQuote, isSetCookie);
      } else {
        const qEnd = scanQuotedHeaderSpan(text, p, lineEnd);
        if (qEnd !== -1) {
          p = qEnd;
        } else if (isSetCookie && afterSemicolon && attrName.toLowerCase() === "expires") {
          HTTP_EXPIRES_DATE_STICKY.lastIndex = p;
          const dateMatch = HTTP_EXPIRES_DATE_STICKY.exec(text);
          if (dateMatch && dateMatch.index + dateMatch[0].length <= lineEnd) {
            p = dateMatch.index + dateMatch[0].length;
          } else {
            p = scanBareCookieValue(text, p, lineEnd, enclosingQuote, isSetCookie);
          }
        } else {
          p = scanBareCookieValue(text, p, lineEnd, enclosingQuote, isSetCookie);
        }
      }
      lastEnd = p;
    } else if (p === valueStart + attrName.length) {
      // Bare single-token cookie value without `=`.
      p = scanBareCookieValue(text, p, lineEnd, enclosingQuote, isSetCookie);
      lastEnd = p;
    } else {
      // Flag attribute (e.g. HttpOnly, Secure) following `;`.
      lastEnd = p;
    }
  }
  return lastEnd;
}

function scrubInlineSensitiveHeaders(text: string): string {
  let out = "";
  let cursor = 0;
  let cachedLt = -2;
  let lineStart = 0;
  let quoteScanPos = 0;
  let enclosingQuote: '"' | "'" | null = null;
  const isInsideUrl = createMonotonicUrlTokenTracker(text);
  for (const match of text.matchAll(INLINE_SENSITIVE_HEADER_PREFIX)) {
    const matchStart = match.index;
    if (matchStart < cursor) continue;
    const header = match[1]!;
    const valueStart = matchStart + match[0].length;
    if (cachedLt !== -1 && valueStart > cachedLt) {
      let prevLineEnd = cachedLt;
      while (prevLineEnd !== -1 && matchStart > prevLineEnd) {
        lineStart = prevLineEnd < 0 ? 0 : prevLineEnd + 1;
        LINE_TERMINATOR_GLOBAL.lastIndex = lineStart;
        const nextLt = LINE_TERMINATOR_GLOBAL.exec(text);
        prevLineEnd = nextLt ? nextLt.index : -1;
      }
      cachedLt = prevLineEnd;
    }
    const lineEnd = cachedLt === -1 ? text.length : cachedLt;
    if (quoteScanPos < lineStart) {
      quoteScanPos = lineStart;
      enclosingQuote = null;
    }
    while (quoteScanPos < matchStart) {
      const ch = text[quoteScanPos]!;
      if (ch === "\\" && enclosingQuote !== null) {
        quoteScanPos += 2;
        continue;
      }
      if (enclosingQuote === null && (ch === '"' || ch === "'")) {
        if (ch === "'" && quoteScanPos > lineStart && /[A-Za-z0-9]/.test(text[quoteScanPos - 1]!)) {
          quoteScanPos += 1;
          continue;
        }
        enclosingQuote = ch;
      } else if (ch === enclosingQuote) {
        if (
          ch === "'" &&
          quoteScanPos > lineStart &&
          /[A-Za-z0-9]/.test(text[quoteScanPos - 1]!) &&
          quoteScanPos + 1 < lineEnd &&
          /[A-Za-z0-9]/.test(text[quoteScanPos + 1]!)
        ) {
          quoteScanPos += 1;
          continue;
        }
        enclosingQuote = null;
      }
      quoteScanPos += 1;
    }
    if (isInsideUrl(lineStart, matchStart)) {
      continue;
    }
    const lowerHeader = header.toLowerCase();
    const isCookie = lowerHeader.endsWith("cookie");
    const isSetCookie = lowerHeader === "set-cookie" || lowerHeader.endsWith(".set-cookie");
    const isAuth = lowerHeader.endsWith("authorization");

    if (text.startsWith(REDACTED_SECRET, valueStart)) {
      if (!isCookie) {
        out += text.slice(cursor, valueStart + REDACTED_SECRET.length);
        cursor = valueStart + REDACTED_SECRET.length;
        quoteScanPos = Math.max(quoteScanPos, cursor);
        continue;
      }
      let check = valueStart + REDACTED_SECRET.length;
      while (check < lineEnd && /[^\S\r\n\u2028\u2029]/.test(text[check]!)) check += 1;
      if (check >= lineEnd || (text[check] !== ";" && !(isSetCookie && text[check] === ","))) {
        out += text.slice(cursor, valueStart + REDACTED_SECRET.length);
        cursor = valueStart + REDACTED_SECRET.length;
        quoteScanPos = Math.max(quoteScanPos, cursor);
        continue;
      }
    }

    let valueEnd: number;
    if (isCookie) {
      valueEnd = scanInlineCookieValue(text, valueStart, lineEnd, enclosingQuote, isSetCookie);
    } else if (isAuth) {
      valueEnd = scanQuotedHeaderSpan(text, valueStart, lineEnd);
      if (valueEnd === -1) {
        AUTH_SCHEME_STICKY.lastIndex = valueStart;
        const schemeMatch = AUTH_SCHEME_STICKY.exec(text);
        if (schemeMatch && schemeMatch.index + schemeMatch[0].length <= lineEnd) {
          const afterScheme = schemeMatch.index + schemeMatch[0].length;
          const scheme = schemeMatch[1]!.toLowerCase();
          if (scheme === "digest") {
            let p = afterScheme;
            let lastEnd = afterScheme;
            while (p < lineEnd) {
              DIGEST_PARAM_KEY_STICKY.lastIndex = p;
              const paramMatch = DIGEST_PARAM_KEY_STICKY.exec(text);
              if (!paramMatch || paramMatch.index + paramMatch[0].length > lineEnd) break;
              if (AUTH_HEADER_NAME_EXACT.test(paramMatch[1]!)) break;
              p = paramMatch.index + paramMatch[0].length;
              const qEnd = scanQuotedHeaderSpan(text, p, lineEnd);
              p = qEnd !== -1 ? qEnd : scanDigestParamBareValue(text, p, lineEnd);
              lastEnd = p;
              AUTH_PARAM_SEP_STICKY.lastIndex = p;
              const sepMatch = AUTH_PARAM_SEP_STICKY.exec(text);
              if (!sepMatch || sepMatch.index + sepMatch[0].length > lineEnd) break;
              p = sepMatch.index + sepMatch[0].length;
            }
            valueEnd =
              lastEnd > afterScheme ? lastEnd : scanBareHeaderToken(text, afterScheme, lineEnd);
          } else {
            const qEnd = scanQuotedHeaderSpan(text, afterScheme, lineEnd);
            valueEnd = qEnd !== -1 ? qEnd : scanBareHeaderToken(text, afterScheme, lineEnd);
          }
        } else {
          valueEnd = scanBareHeaderToken(text, valueStart, lineEnd);
        }
      }
    } else {
      const qEnd = scanQuotedHeaderSpan(text, valueStart, lineEnd);
      valueEnd = qEnd !== -1 ? qEnd : scanBareHeaderToken(text, valueStart, lineEnd);
    }

    if (valueEnd > valueStart) {
      out += text.slice(cursor, matchStart) + `${header}: ${REDACTED_SECRET}`;
      cursor = valueEnd;
      quoteScanPos = Math.max(quoteScanPos, valueEnd);
    }
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function scanShellDoubleQuotedSpan(
  text: string,
  start: number,
  end: number,
  stopAtUnescapedQuote: '"' | "'" | null = null,
): number {
  if (start >= end) return -1;
  if (text[start] === '"') {
    let i = start + 1;
    let innerBraceDepth = 0;
    const quoteStack: number[] = [];
    while (i < end) {
      const ch = text[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (stopAtUnescapedQuote !== null && ch === stopAtUnescapedQuote) {
        return i;
      }
      if (ch === "$" && i + 1 < end && text[i + 1] === "{") {
        innerBraceDepth += 1;
        i += 2;
        continue;
      }
      if (ch === "}" && innerBraceDepth > 0) {
        innerBraceDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === '"') {
        if (innerBraceDepth > 0) {
          quoteStack.push(innerBraceDepth);
          innerBraceDepth = 0;
          i += 1;
          continue;
        }
        if (quoteStack.length > 0) {
          innerBraceDepth = quoteStack.pop()!;
          i += 1;
          continue;
        }
        return i + 1;
      }
      i += 1;
    }
    return end;
  }
  if (start + 1 < end && text[start] === "\\" && text[start + 1] === '"') {
    let i = start + 2;
    let innerBraceDepth = 0;
    const quoteStack: Array<{ savedBraceDepth: number; closeMod: number }> = [];
    while (i < end) {
      const ch = text[i]!;
      if (ch === "$" && i + 1 < end && text[i + 1] === "{") {
        innerBraceDepth += 1;
        i += 2;
        continue;
      }
      if (ch === "}" && innerBraceDepth > 0) {
        innerBraceDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === '"' || (stopAtUnescapedQuote !== null && ch === stopAtUnescapedQuote)) {
        let backslashes = 0;
        while (i - 1 - backslashes >= start + 2 && text[i - 1 - backslashes] === "\\") {
          backslashes += 1;
        }
        if (stopAtUnescapedQuote !== null && ch === stopAtUnescapedQuote && backslashes % 2 === 0) {
          return i;
        }
        if (ch === '"') {
          const mod = backslashes % 4;
          if (mod === 1 || mod === 3) {
            if (innerBraceDepth > 0) {
              quoteStack.push({ savedBraceDepth: innerBraceDepth, closeMod: mod });
              innerBraceDepth = 0;
              i += 1;
              continue;
            }
            if (quoteStack.length > 0 && quoteStack.at(-1)!.closeMod === mod) {
              innerBraceDepth = quoteStack.pop()!.savedBraceDepth;
              i += 1;
              continue;
            }
            if (quoteStack.length === 0 && innerBraceDepth === 0 && mod === 1) {
              return i + 1;
            }
          }
        }
      }
      i += 1;
    }
    return end;
  }
  return -1;
}

const ENGLISH_CONTRACTION_SUFFIX = /^(?:t|s|d|ll|re|ve|m)(?=$|[\s,.;:!?)\]}])/i;

function isEnglishContractionApostrophe(text: string, idx: number, lineStart: number): boolean {
  return (
    idx > lineStart &&
    /[A-Za-z]/.test(text[idx - 1]!) &&
    ENGLISH_CONTRACTION_SUFFIX.test(text.slice(idx + 1, idx + 4))
  );
}

function findNextUnescapedChar(
  text: string,
  start: number,
  end: number,
  target: '"' | "'",
): number {
  let i = start;
  while (i < end) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === target) return i;
    i += 1;
  }
  return end;
}

function buildQuoteBalanceCache(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  enclosingQuote: '"' | "'" | null,
) {
  const len = Math.max(0, rangeEnd - rangeStart);
  const runBs = new Int32Array(len);
  const dqPrefix = new Int32Array(len + 1);
  const prevNonWsCode = new Uint16Array(len);
  let bs = 0;
  let lastNonWs = 0;
  for (let rel = 0; rel < len; rel += 1) {
    runBs[rel] = bs;
    prevNonWsCode[rel] = lastNonWs;
    const ch = text[rangeStart + rel]!;
    const isDq = ch === '"' && (enclosingQuote === '"' ? bs % 4 === 1 : bs % 2 === 0);
    dqPrefix[rel + 1] = dqPrefix[rel]! + (isDq ? 1 : 0);
    if (!/\s/.test(ch)) {
      lastNonWs = ch.charCodeAt(0);
    }
    if (ch === "\\") {
      bs += 1;
    } else {
      bs = 0;
    }
  }
  const isTruncatedOpenerDq = (rel: number, idx: number, contentStart: number): 0 | 1 => {
    const prevCode = prevNonWsCode[rel]!;
    if (prevCode === 0 || /[=:([{,;]/.test(String.fromCharCode(prevCode))) {
      return 1;
    }
    if (
      idx > rangeStart &&
      /\s/.test(text[idx - 1]!) &&
      contentStart < rangeEnd &&
      !/[\s,;)\]}]/.test(text[contentStart]!)
    ) {
      return 1;
    }
    return 0;
  };
  const nextRawSqAfter = new Int32Array(len);
  const nextNonContrSqAfter = new Int32Array(len);
  const nextCloseDqAfter = new Int32Array(len);
  let nextRawSq = -1;
  let nextNonContrSq = -1;
  let nextCloseDq = -1;
  for (let rel = len - 1; rel >= 0; rel -= 1) {
    nextRawSqAfter[rel] = nextRawSq;
    nextNonContrSqAfter[rel] = nextNonContrSq;
    nextCloseDqAfter[rel] = nextCloseDq;
    const idx = rangeStart + rel;
    const ch = text[idx]!;
    const leadBs = runBs[rel]!;
    if (ch === "'") {
      if (enclosingQuote === null || leadBs % 2 === 0) {
        nextRawSq = idx;
        if (!isEnglishContractionApostrophe(text, idx, rangeStart)) {
          nextNonContrSq = idx;
        }
      }
    } else if (ch === '"') {
      if (enclosingQuote === '"') {
        if (leadBs % 4 === 1) {
          nextCloseDq = idx;
        }
      } else if (leadBs % 2 === 0) {
        nextCloseDq = idx;
      }
    }
  }
  const suffixBalancedAllowAnyUnclosedDq = new Uint8Array(len + 1);
  const suffixBalancedAllowOpenerUnclosedDq = new Uint8Array(len + 1);
  suffixBalancedAllowAnyUnclosedDq[len] = 1;
  suffixBalancedAllowOpenerUnclosedDq[len] = 1;
  for (let rel = len - 1; rel >= 0; rel -= 1) {
    const idx = rangeStart + rel;
    const ch = text[idx]!;
    if (enclosingQuote === '"') {
      if (ch === "\\" && idx + 1 < rangeEnd) {
        if (text[idx + 1] === '"' && runBs[rel + 1]! % 4 === 1) {
          const cDq = nextCloseDqAfter[rel + 1]!;
          if (cDq !== -1) {
            const after = cDq + 1 - rangeStart;
            suffixBalancedAllowAnyUnclosedDq[rel] = suffixBalancedAllowAnyUnclosedDq[after]!;
            suffixBalancedAllowOpenerUnclosedDq[rel] = suffixBalancedAllowOpenerUnclosedDq[after]!;
          } else {
            suffixBalancedAllowAnyUnclosedDq[rel] = 1;
            suffixBalancedAllowOpenerUnclosedDq[rel] = isTruncatedOpenerDq(rel, idx, idx + 2);
          }
        } else {
          const next = Math.min(len, rel + 2);
          suffixBalancedAllowAnyUnclosedDq[rel] = suffixBalancedAllowAnyUnclosedDq[next]!;
          suffixBalancedAllowOpenerUnclosedDq[rel] = suffixBalancedAllowOpenerUnclosedDq[next]!;
        }
      } else if (ch === "'") {
        if (isEnglishContractionApostrophe(text, idx, rangeStart)) {
          suffixBalancedAllowAnyUnclosedDq[rel] = suffixBalancedAllowAnyUnclosedDq[rel + 1]!;
          suffixBalancedAllowOpenerUnclosedDq[rel] = suffixBalancedAllowOpenerUnclosedDq[rel + 1]!;
        } else {
          const cSq = nextNonContrSqAfter[rel]!;
          const isMidWord =
            idx > rangeStart &&
            /[A-Za-z0-9]/.test(text[idx - 1]!) &&
            idx + 1 < rangeEnd &&
            /[A-Za-z0-9]/.test(text[idx + 1]!);
          const pairedAny =
            cSq !== -1 ? suffixBalancedAllowAnyUnclosedDq[cSq + 1 - rangeStart]! : 0;
          const pairedOpener =
            cSq !== -1 ? suffixBalancedAllowOpenerUnclosedDq[cSq + 1 - rangeStart]! : 0;
          suffixBalancedAllowAnyUnclosedDq[rel] = isMidWord
            ? pairedAny || suffixBalancedAllowAnyUnclosedDq[rel + 1]!
            : pairedAny;
          suffixBalancedAllowOpenerUnclosedDq[rel] = isMidWord
            ? pairedOpener || suffixBalancedAllowOpenerUnclosedDq[rel + 1]!
            : pairedOpener;
        }
      } else {
        suffixBalancedAllowAnyUnclosedDq[rel] = suffixBalancedAllowAnyUnclosedDq[rel + 1]!;
        suffixBalancedAllowOpenerUnclosedDq[rel] = suffixBalancedAllowOpenerUnclosedDq[rel + 1]!;
      }
    } else {
      if (ch === "\\" && idx + 1 < rangeEnd) {
        const next = Math.min(len, rel + 2);
        suffixBalancedAllowAnyUnclosedDq[rel] = suffixBalancedAllowAnyUnclosedDq[next]!;
        suffixBalancedAllowOpenerUnclosedDq[rel] = suffixBalancedAllowOpenerUnclosedDq[next]!;
      } else if (ch === '"') {
        const cDq = nextCloseDqAfter[rel]!;
        if (cDq !== -1) {
          const after = cDq + 1 - rangeStart;
          suffixBalancedAllowAnyUnclosedDq[rel] = suffixBalancedAllowAnyUnclosedDq[after]!;
          suffixBalancedAllowOpenerUnclosedDq[rel] = suffixBalancedAllowOpenerUnclosedDq[after]!;
        } else {
          suffixBalancedAllowAnyUnclosedDq[rel] = 1;
          suffixBalancedAllowOpenerUnclosedDq[rel] = isTruncatedOpenerDq(rel, idx, idx + 1);
        }
      } else if (ch === "'") {
        if (isEnglishContractionApostrophe(text, idx, rangeStart)) {
          suffixBalancedAllowAnyUnclosedDq[rel] = suffixBalancedAllowAnyUnclosedDq[rel + 1]!;
          suffixBalancedAllowOpenerUnclosedDq[rel] = suffixBalancedAllowOpenerUnclosedDq[rel + 1]!;
        } else {
          const cSq = nextNonContrSqAfter[rel]!;
          const isMidWord =
            idx > rangeStart &&
            /[A-Za-z0-9]/.test(text[idx - 1]!) &&
            idx + 1 < rangeEnd &&
            /[A-Za-z0-9]/.test(text[idx + 1]!);
          const pairedAny =
            cSq !== -1 ? suffixBalancedAllowAnyUnclosedDq[cSq + 1 - rangeStart]! : 0;
          const pairedOpener =
            cSq !== -1 ? suffixBalancedAllowOpenerUnclosedDq[cSq + 1 - rangeStart]! : 0;
          suffixBalancedAllowAnyUnclosedDq[rel] = isMidWord
            ? pairedAny || suffixBalancedAllowAnyUnclosedDq[rel + 1]!
            : pairedAny;
          suffixBalancedAllowOpenerUnclosedDq[rel] = isMidWord
            ? pairedOpener || suffixBalancedAllowOpenerUnclosedDq[rel + 1]!
            : pairedOpener;
        }
      } else {
        suffixBalancedAllowAnyUnclosedDq[rel] = suffixBalancedAllowAnyUnclosedDq[rel + 1]!;
        suffixBalancedAllowOpenerUnclosedDq[rel] = suffixBalancedAllowOpenerUnclosedDq[rel + 1]!;
      }
    }
  }
  return {
    rangeStart,
    rangeEnd,
    enclosingQuote,
    dqPrefix,
    nextRawSqAfter,
    nextNonContrSqAfter,
    suffixBalancedAllowAnyUnclosedDq,
    suffixBalancedAllowOpenerUnclosedDq,
  };
}

function scrubInlineCredentialAssignments(text: string): string {
  let out = "";
  let cursor = 0;
  let cachedLt = -2;
  let lineStart = 0;
  let quoteScanPos = 0;
  let enclosingQuote: '"' | "'" | null = null;
  let enclosingQuoteStart = 0;
  let cachedEnclosingEnd = -1;
  let lineTopQuoteCache: ReturnType<typeof buildQuoteBalanceCache> | undefined;
  let enclosingQuoteCache: ReturnType<typeof buildQuoteBalanceCache> | undefined;
  const isInsideUrl = createMonotonicUrlTokenTracker(text);

  const ensureQuoteBalance = (rangeStart: number, rangeEnd: number, encQuote: '"' | "'" | null) => {
    if (encQuote === null) {
      if (
        lineTopQuoteCache &&
        lineTopQuoteCache.rangeStart === rangeStart &&
        lineTopQuoteCache.rangeEnd === rangeEnd
      ) {
        return lineTopQuoteCache;
      }
      lineTopQuoteCache = buildQuoteBalanceCache(text, rangeStart, rangeEnd, null);
      return lineTopQuoteCache;
    }
    if (
      enclosingQuoteCache &&
      enclosingQuoteCache.rangeStart === rangeStart &&
      enclosingQuoteCache.rangeEnd === rangeEnd &&
      enclosingQuoteCache.enclosingQuote === encQuote
    ) {
      return enclosingQuoteCache;
    }
    enclosingQuoteCache = buildQuoteBalanceCache(text, rangeStart, rangeEnd, encQuote);
    return enclosingQuoteCache;
  };

  for (const match of text.matchAll(INLINE_CREDENTIAL_ASSIGNMENT_PREFIX)) {
    const matchStart = match.index;
    if (matchStart < cursor) continue;
    const key = match[1]!;
    const sep = match[2]!;
    const valueStart = matchStart + match[0].length;
    if (cachedLt !== -1 && valueStart > cachedLt) {
      let prevLineEnd = cachedLt;
      while (prevLineEnd !== -1 && matchStart > prevLineEnd) {
        lineStart = prevLineEnd < 0 ? 0 : prevLineEnd + 1;
        LINE_TERMINATOR_GLOBAL.lastIndex = lineStart;
        const nextLt = LINE_TERMINATOR_GLOBAL.exec(text);
        prevLineEnd = nextLt ? nextLt.index : -1;
      }
      cachedLt = prevLineEnd;
    }
    const lineEnd = cachedLt === -1 ? text.length : cachedLt;
    if (quoteScanPos < lineStart) {
      quoteScanPos = lineStart;
      enclosingQuote = null;
      enclosingQuoteStart = lineStart;
      cachedEnclosingEnd = -1;
    }
    while (quoteScanPos < matchStart) {
      const ch = text[quoteScanPos]!;
      if (ch === "\\" && enclosingQuote !== null) {
        quoteScanPos += 2;
        continue;
      }
      if (enclosingQuote === null && (ch === '"' || ch === "'")) {
        if (ch === "'" && quoteScanPos > lineStart && /[A-Za-z0-9]/.test(text[quoteScanPos - 1]!)) {
          quoteScanPos += 1;
          continue;
        }
        enclosingQuote = ch;
        enclosingQuoteStart = quoteScanPos + 1;
        cachedEnclosingEnd = -1;
      } else if (ch === enclosingQuote) {
        if (
          ch === "'" &&
          quoteScanPos > lineStart &&
          /[A-Za-z0-9]/.test(text[quoteScanPos - 1]!) &&
          quoteScanPos + 1 < lineEnd &&
          /[A-Za-z0-9]/.test(text[quoteScanPos + 1]!)
        ) {
          quoteScanPos += 1;
          continue;
        }
        enclosingQuote = null;
        enclosingQuoteStart = lineStart;
        cachedEnclosingEnd = -1;
      }
      quoteScanPos += 1;
    }
    const prevChar = matchStart > 0 ? text[matchStart - 1] : "";
    if (prevChar !== "?" && prevChar !== "&" && isInsideUrl(lineStart, matchStart)) {
      continue;
    }
    if (
      text.startsWith(REDACTED_SECRET, valueStart) ||
      text.startsWith(IRREVERSIBLE_REDACTED, valueStart)
    ) {
      continue;
    }
    let rangeStart = lineStart;
    let effectiveEnd = lineEnd;
    if (enclosingQuote !== null) {
      rangeStart = enclosingQuoteStart;
      if (cachedEnclosingEnd < valueStart) {
        cachedEnclosingEnd = findNextUnescapedChar(text, valueStart, lineEnd, enclosingQuote);
      }
      effectiveEnd = cachedEnclosingEnd;
    }
    let p = valueStart;
    let braceDepth = 0;
    let firstQEnd = -1;
    while (p < lineEnd) {
      const ch = text[p]!;
      if (enclosingQuote !== null && ch === enclosingQuote) {
        break;
      }
      if (ch === '"' || (ch === "\\" && p + 1 < lineEnd && text[p + 1] === '"')) {
        const qSpanEnd = scanShellDoubleQuotedSpan(text, p, lineEnd, enclosingQuote);
        if (qSpanEnd > p) {
          if (p === valueStart) firstQEnd = qSpanEnd;
          p = qSpanEnd;
          continue;
        }
      }
      if (ch === "\\" && p + 1 < lineEnd && text[p + 1] === "'") {
        const qSpanEnd = scanQuotedHeaderSpan(text, p, lineEnd, enclosingQuote);
        if (qSpanEnd > p) {
          if (p === valueStart) firstQEnd = qSpanEnd;
          p = qSpanEnd;
          continue;
        }
      }
      if (ch === "'") {
        const qb = ensureQuoteBalance(rangeStart, effectiveEnd, enclosingQuote);
        const rel = p - qb.rangeStart;
        const isMidWordAtTopLevel =
          p > valueStart && braceDepth === 0 && /[A-Za-z0-9]/.test(text[p - 1]!);
        if (!isMidWordAtTopLevel) {
          const cSq = rel >= 0 && rel < qb.nextRawSqAfter.length ? qb.nextRawSqAfter[rel]! : -1;
          if (cSq !== -1) {
            if (p === valueStart) firstQEnd = cSq + 1;
            p = cSq + 1;
            continue;
          }
          p += 1;
          continue;
        }
        const q2 =
          rel >= 0 && rel < qb.nextNonContrSqAfter.length ? qb.nextNonContrSqAfter[rel]! : -1;
        if (q2 !== -1) {
          const q2Rel = q2 - qb.rangeStart;
          const dqBetween = qb.dqPrefix[q2Rel]! - qb.dqPrefix[rel + 1]!;
          const isBalanced =
            dqBetween === 0
              ? qb.suffixBalancedAllowAnyUnclosedDq[q2Rel + 1] === 1
              : qb.suffixBalancedAllowOpenerUnclosedDq[q2Rel + 1] === 1;
          if (isBalanced) {
            p = q2 + 1;
            continue;
          }
        }
        p += 1;
        continue;
      }
      if (ch === "$" && p + 1 < lineEnd && text[p + 1] === "{") {
        braceDepth += 1;
        p += 2;
        continue;
      }
      if (ch === "}" && braceDepth > 0) {
        braceDepth -= 1;
        p += 1;
        continue;
      }
      if (braceDepth === 0 && /[\s\\,;&)}\]]/.test(ch)) {
        break;
      }
      p += 1;
    }
    const valEnd = p;
    if (valEnd <= valueStart) continue;
    const rawVal = text.slice(valueStart, valEnd);
    const singleInner = firstQEnd === valEnd ? extractClosedQuotedInner(rawVal) : null;
    if (singleInner !== null) {
      if (isAlreadyScrubbedJsonValue(singleInner) || SHELL_VAR_REF_EXACT.test(singleInner)) {
        continue;
      }
    } else if (isAlreadyScrubbedJsonValue(rawVal) || SHELL_VAR_REF_EXACT.test(rawVal)) {
      continue;
    }
    out += `${text.slice(cursor, matchStart)}${key}${sep}${REDACTED_SECRET}`;
    cursor = valEnd;
    quoteScanPos = Math.max(quoteScanPos, valEnd);
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function scanJsonStringToken(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\r" || ch === "\n") return -1;
    if (ch === "\\") {
      if (i + 1 < text.length && (text[i + 1] === "\r" || text[i + 1] === "\n")) {
        return -1;
      }
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i += 1;
  }
  return -1;
}

// In 1-level escaped JSON strings, closing quotes follow 4k+1 backslashes (inner escaped quotes follow 4k+3).
function scanOneLevelEscapedJsonString(text: string, start: number): number {
  let j = start + 2;
  let runBs = 0;
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === "\\") {
      runBs += 1;
    } else {
      if (ch === '"' && runBs % 4 === 1) {
        return j + 1;
      }
      runBs = 0;
    }
    j += 1;
  }
  return -1;
}

function decodeOneLevelEscapedKey(escapedToken: string): string {
  try {
    const once = JSON.parse(`"${escapedToken.replace(/[\r\n\t]/g, " ")}"`) as unknown;
    if (typeof once === "string") {
      if (once.startsWith('"') && once.endsWith('"')) {
        try {
          const twice = JSON.parse(once) as unknown;
          if (typeof twice === "string") return twice;
        } catch {
          return once.slice(1, -1);
        }
      }
      return once;
    }
  } catch {
    // Fallback to raw inner slice.
  }
  return escapedToken.slice(2, -2);
}

function isAlreadyScrubbedJsonValue(inner: string): boolean {
  const trimmed = inner.trim();
  return (
    trimmed.length === 0 ||
    trimmed === REDACTED_SECRET ||
    trimmed === "<redacted>" ||
    trimmed === IRREVERSIBLE_REDACTED
  );
}

function isSafeEnvStringValue(inner: string): boolean {
  return SAFE_ENV_LITERAL.test(inner) || SAFE_UTC_TZ_VALUE.test(inner);
}

function matchJsonNumberAt(text: string, pos: number): number {
  if (pos >= text.length) return -1;
  const ch = text[pos]!;
  if (ch !== "-" && (ch < "0" || ch > "9")) return -1;
  if (pos > 0 && /[A-Za-z0-9_.]/.test(text[pos - 1]!)) return -1;
  JSON_NUMBER_STICKY.lastIndex = pos;
  const match = JSON_NUMBER_STICKY.exec(text);
  if (!match) return -1;
  const end = pos + match[0].length;
  if (end < text.length && /[A-Za-z0-9_.]/.test(text[end]!)) return -1;
  return end;
}

function scrubUnescapedJsonContainer(
  text: string,
  openIdx: number,
  bracketMarker: string,
  options: { readonly isEnv: boolean; readonly redactNumbers: boolean },
): { readonly end: number; readonly replacement: string } {
  const opener = text[openIdx]!;
  const closers: Array<"]" | "}"> = [opener === "[" ? "]" : "}"];
  let i = openIdx + 1;
  let chunkStart = openIdx + 1;
  let out = opener === "[" ? `[${bracketMarker}` : "{";
  while (i < text.length && closers.length > 0) {
    const ch = text[i]!;
    if (ch === "," || ch === ":" || /\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "[") {
      closers.push("]");
      out += `${text.slice(chunkStart, i + 1)}${bracketMarker}`;
      chunkStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === "{") {
      closers.push("}");
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (closers.at(-1) === "]") {
        closers.pop();
      } else if (closers.at(-1) === "}" && closers.at(-2) === "]") {
        closers.pop();
        closers.pop();
      } else {
        return { end: i, replacement: out + text.slice(chunkStart, i) };
      }
      i += 1;
      if (closers.length === 0) {
        return { end: i, replacement: out + text.slice(chunkStart, i) };
      }
      continue;
    }
    if (ch === "}") {
      if (closers.at(-1) === "}") {
        closers.pop();
        i += 1;
        if (closers.length === 0) {
          return { end: i, replacement: out + text.slice(chunkStart, i) };
        }
        continue;
      }
      // Outer object closed before the array closed; stop here so the outer loop handles remaining keys.
      return { end: i, replacement: out + text.slice(chunkStart, i) };
    }
    if (ch === '"') {
      const strEnd = scanJsonStringToken(text, i);
      if (strEnd === -1) {
        out += `${text.slice(chunkStart, i)}"${REDACTED_SECRET}"`;
        return { end: text.length, replacement: out };
      }
      if (closers.at(-1) === "}" && isFollowedByColon(text, strEnd)) {
        i = strEnd;
        continue;
      }
      const inner = text.slice(i + 1, strEnd - 1);
      if (!isAlreadyScrubbedJsonValue(inner) && !(options.isEnv && isSafeEnvStringValue(inner))) {
        out += `${text.slice(chunkStart, i)}"${REDACTED_SECRET}"`;
        chunkStart = strEnd;
      }
      i = strEnd;
      continue;
    }
    if (options.redactNumbers) {
      const numEnd = matchJsonNumberAt(text, i);
      if (numEnd !== -1) {
        out += `${text.slice(chunkStart, i)}"${REDACTED_SECRET}"`;
        chunkStart = numEnd;
        i = numEnd;
        continue;
      }
    }
    i += 1;
  }
  return { end: i, replacement: out + text.slice(chunkStart, i) };
}

function scrubEscapedJsonContainer(
  text: string,
  openIdx: number,
  options: { readonly isEnv: boolean; readonly redactNumbers: boolean },
): { readonly end: number; readonly replacement: string } {
  const opener = text[openIdx]!;
  const closers: Array<"]" | "}"> = [opener === "[" ? "]" : "}"];
  let i = openIdx + 1;
  let chunkStart = openIdx;
  let out = "";
  while (i < text.length && closers.length > 0) {
    const ch = text[i]!;
    if (ch === "," || ch === ":" || /\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "[") {
      closers.push("]");
      i += 1;
      continue;
    }
    if (ch === "{") {
      closers.push("}");
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (closers.at(-1) === "]") {
        closers.pop();
      } else if (closers.at(-1) === "}" && closers.at(-2) === "]") {
        closers.pop();
        closers.pop();
      } else {
        return { end: i, replacement: out + text.slice(chunkStart, i) };
      }
      i += 1;
      if (closers.length === 0) {
        return { end: i, replacement: out + text.slice(chunkStart, i) };
      }
      continue;
    }
    if (ch === "}") {
      if (closers.at(-1) === "}") {
        closers.pop();
        i += 1;
        if (closers.length === 0) {
          return { end: i, replacement: out + text.slice(chunkStart, i) };
        }
        continue;
      }
      return { end: i, replacement: out + text.slice(chunkStart, i) };
    }
    if (ch === "\\" && i + 1 < text.length && text[i + 1] === '"') {
      const strEnd = scanOneLevelEscapedJsonString(text, i);
      if (strEnd === -1) {
        out += `${text.slice(chunkStart, i)}\\"${REDACTED_SECRET}\\"`;
        return { end: text.length, replacement: out };
      }
      if (closers.at(-1) === "}" && isFollowedByColon(text, strEnd)) {
        i = strEnd;
        continue;
      }
      const inner = text.slice(i + 2, strEnd - 2);
      if (!isAlreadyScrubbedJsonValue(inner) && !(options.isEnv && isSafeEnvStringValue(inner))) {
        out += `${text.slice(chunkStart, i)}\\"${REDACTED_SECRET}\\"`;
        chunkStart = strEnd;
      }
      i = strEnd;
      continue;
    }
    if (options.redactNumbers) {
      const numEnd = matchJsonNumberAt(text, i);
      if (numEnd !== -1) {
        out += `${text.slice(chunkStart, i)}\\"${REDACTED_SECRET}\\"`;
        chunkStart = numEnd;
        i = numEnd;
        continue;
      }
    }
    i += 1;
  }
  return { end: i, replacement: out + text.slice(chunkStart, i) };
}

function hasPairedEscapedQuoteOnLine(text: string, startAfterEscQuote: number): boolean {
  let j = startAfterEscQuote;
  let runBs = 0;
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === "\r" || ch === "\n") return true;
    if (ch === "\\") {
      runBs += 1;
    } else {
      if (ch === '"') {
        return runBs % 2 === 1;
      }
      runBs = 0;
    }
    j += 1;
  }
  return true;
}

function previousNonWhitespaceChar(text: string, offset: number): string | null {
  let k = offset - 1;
  while (k >= 0) {
    const ch = text[k]!;
    if (!/\s/.test(ch)) return ch;
    k -= 1;
  }
  return null;
}

function scrubUnescapedJsonSensitiveHeaders(
  text: string,
  depth: number,
  matchKey: (key: string) => boolean,
  bracketMarker: string,
  redactNumbers: boolean,
): string {
  let out = "";
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      if (i + 1 < text.length && text[i + 1] === '"' && !hasPairedEscapedQuoteOnLine(text, i + 2)) {
        // Unpaired `\"cookie":` — advance by 1 so the next iteration parses `"cookie":` cleanly.
        i += 1;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch !== '"') {
      i += 1;
      continue;
    }
    const strEnd = scanJsonStringToken(text, i);
    if (strEnd === -1) {
      i += 1;
      continue;
    }
    let p = strEnd;
    while (p < text.length && /\s/.test(text[p]!)) p += 1;
    if (p < text.length && text[p] === ":") {
      const rawSlice = text.slice(i, strEnd);
      let decodedKey = text.slice(i + 1, strEnd - 1);
      try {
        decodedKey = JSON.parse(rawSlice) as string;
      } catch {
        // Keep raw inner slice if malformed.
      }
      if (!matchKey(decodedKey)) {
        i = p + 1;
        continue;
      }
      const isEnv = /^env$/i.test(decodedKey);
      let valPos = p + 1;
      while (valPos < text.length && /\s/.test(text[valPos]!)) valPos += 1;
      if (valPos < text.length && text[valPos] === '"') {
        const valEnd = scanJsonStringToken(text, valPos);
        if (valEnd === -1) {
          out += `${text.slice(cursor, valPos)}"${REDACTED_SECRET}"`;
          cursor = text.length;
          break;
        }
        const inner = text.slice(valPos + 1, valEnd - 1);
        if (!isAlreadyScrubbedJsonValue(inner) && !(isEnv && isSafeEnvStringValue(inner))) {
          out += `${text.slice(cursor, valPos)}"${REDACTED_SECRET}"`;
          cursor = valEnd;
        }
        i = valEnd;
        continue;
      } else if (valPos < text.length && (text[valPos] === "[" || text[valPos] === "{")) {
        const container = scrubUnescapedJsonContainer(text, valPos, bracketMarker, {
          isEnv,
          redactNumbers,
        });
        if (container.replacement !== text.slice(valPos, container.end)) {
          out += text.slice(cursor, valPos) + container.replacement;
          cursor = container.end;
        }
        i = container.end;
        continue;
      } else if (redactNumbers && valPos < text.length) {
        const numEnd = matchJsonNumberAt(text, valPos);
        if (numEnd !== -1) {
          out += `${text.slice(cursor, valPos)}"${REDACTED_SECRET}"`;
          cursor = numEnd;
          i = numEnd;
          continue;
        }
      }
      i = valPos;
      continue;
    }
    const rawSlice = text.slice(i, strEnd);
    const hasEmbeddedEscapedJson = rawSlice.includes(":") && rawSlice.includes('\\"');
    if (depth < 3 && hasEmbeddedEscapedJson) {
      try {
        const inner = JSON.parse(rawSlice) as unknown;
        if (typeof inner === "string") {
          const scrubbedInner = scrubJsonSensitiveHeaders(
            inner,
            depth + 1,
            matchKey,
            "",
            redactNumbers,
          );
          if (scrubbedInner !== inner) {
            out += text.slice(cursor, i) + JSON.stringify(scrubbedInner);
            cursor = strEnd;
          }
          i = strEnd;
          continue;
        }
      } catch {
        // Fall through to stray-quote check below.
      }
    }
    const prevNonWs = previousNonWhitespaceChar(text, i);
    if (
      prevNonWs !== "{" &&
      prevNonWs !== "[" &&
      prevNonWs !== "," &&
      prevNonWs !== ":" &&
      !hasEmbeddedEscapedJson
    ) {
      // Stray unmatched quote (e.g. `prefix " {"cookie":[...]}`): step by 1 to recover quote parity.
      i += 1;
      continue;
    }
    i = strEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function scrubEscapedJsonSensitiveHeaders(
  text: string,
  matchKey: (key: string) => boolean,
  redactNumbers: boolean,
): string {
  if (!text.includes('\\"') || !text.includes(":")) return text;
  let out = "";
  let cursor = 0;
  let i = 0;
  let outerBs = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      outerBs += 1;
      i += 1;
      continue;
    }
    if (ch !== '"') {
      outerBs = 0;
      i += 1;
      continue;
    }
    if (outerBs === 1) {
      outerBs = 0;
      const tokStart = i - 1;
      const tokEnd = scanOneLevelEscapedJsonString(text, tokStart);
      if (tokEnd === -1) {
        break;
      }
      let p = tokEnd;
      while (p < text.length && /\s/.test(text[p]!)) p += 1;
      if (p >= text.length || text[p] !== ":") {
        i = tokEnd;
        continue;
      }
      const decodedKey = decodeOneLevelEscapedKey(text.slice(tokStart, tokEnd));
      if (!matchKey(decodedKey)) {
        i = p + 1;
        continue;
      }
      const isEnv = /^env$/i.test(decodedKey);
      let valPos = p + 1;
      while (valPos < text.length && /\s/.test(text[valPos]!)) valPos += 1;
      if (valPos + 1 < text.length && text[valPos] === "\\" && text[valPos + 1] === '"') {
        const valEnd = scanOneLevelEscapedJsonString(text, valPos);
        if (valEnd === -1) {
          out += `${text.slice(cursor, valPos)}\\"${REDACTED_SECRET}\\"`;
          cursor = text.length;
          break;
        }
        const inner = text.slice(valPos + 2, valEnd - 2);
        if (!isAlreadyScrubbedJsonValue(inner) && !(isEnv && isSafeEnvStringValue(inner))) {
          out += `${text.slice(cursor, valPos)}\\"${REDACTED_SECRET}\\"`;
          cursor = valEnd;
        }
        i = valEnd;
        continue;
      } else if (valPos < text.length && (text[valPos] === "[" || text[valPos] === "{")) {
        const container = scrubEscapedJsonContainer(text, valPos, { isEnv, redactNumbers });
        if (container.replacement !== text.slice(valPos, container.end)) {
          out += text.slice(cursor, valPos) + container.replacement;
          cursor = container.end;
        }
        i = container.end;
        continue;
      } else if (redactNumbers && valPos < text.length) {
        const numEnd = matchJsonNumberAt(text, valPos);
        if (numEnd !== -1) {
          out += `${text.slice(cursor, valPos)}\\"${REDACTED_SECRET}\\"`;
          cursor = numEnd;
          i = numEnd;
          continue;
        }
      }
      i = valPos;
      continue;
    }
    outerBs = 0;
    i += 1;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function scrubJsonSensitiveHeaders(
  text: string,
  depth: number,
  matchKey: (key: string) => boolean,
  bracketMarker: string,
  redactNumbers: boolean,
): string {
  if (!text.includes('"') || !text.includes(":")) return text;
  const pass1 = scrubUnescapedJsonSensitiveHeaders(
    text,
    depth,
    matchKey,
    bracketMarker,
    redactNumbers,
  );
  return depth === 0 ? scrubEscapedJsonSensitiveHeaders(pass1, matchKey, redactNumbers) : pass1;
}

export function scrubGatewayCredentialsLinear(
  text: string,
  options?: { readonly includeCredentialJsonKeys?: boolean | undefined },
): string {
  if (!POSSIBLE_CREDENTIAL_PRECHECK.test(text) && !hasSecretFastPrefilter(text)) {
    return scrubSecrets(text, { structuredOnly: true });
  }
  const includeCredentialJsonKeys = options?.includeCredentialJsonKeys === true;
  const matchKey = includeCredentialJsonKeys
    ? (key: string) => isStrictCredentialJsonKey(key) || /^env$/i.test(key)
    : isSensitiveHeaderAttribute;
  const inlineScrubbed = scrubInlineSensitiveHeaders(text);
  const needsUnicodeLineMarkers =
    inlineScrubbed.includes("\u2028") || inlineScrubbed.includes("\u2029");
  const needsBracketMarker =
    inlineScrubbed.includes("[") && inlineScrubbed.includes('"') && inlineScrubbed.includes(":");
  let scrubbed: string;
  if (!needsUnicodeLineMarkers && !needsBracketMarker) {
    const jsonScrubbed = scrubJsonSensitiveHeaders(
      inlineScrubbed,
      0,
      matchKey,
      "",
      includeCredentialJsonKeys,
    );
    scrubbed = scrubSecrets(jsonScrubbed);
  } else {
    const nonceHex = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    // Transient `]` marker bounds shared JSON_HEADER_ARRAY_RE to O(1) even with unpaired or stray quotes.
    const bracketMarker = needsBracketMarker ? `\u0001RB_${nonceHex}]\u0002` : "";
    const lsMarker = `\n\u0001LS_${nonceHex}\u0002\n`;
    const psMarker = `\n\u0001PS_${nonceHex}\u0002\n`;
    const jsonScrubbed = scrubJsonSensitiveHeaders(
      inlineScrubbed,
      0,
      matchKey,
      bracketMarker,
      includeCredentialJsonKeys,
    );
    let encoded = needsUnicodeLineMarkers
      ? jsonScrubbed.replaceAll("\u2028", lsMarker).replaceAll("\u2029", psMarker)
      : jsonScrubbed;
    if (bracketMarker) {
      encoded = encoded.replace(
        SHARED_JSON_HEADER_ARRAY_OPENER_RE,
        (match, _g1, offset: number, src: string) =>
          src.startsWith(bracketMarker, offset + match.length) ? match : match + bracketMarker,
      );
    }
    scrubbed = scrubSecrets(encoded);
    if (bracketMarker) scrubbed = scrubbed.replaceAll(bracketMarker, "");
    if (needsUnicodeLineMarkers) {
      scrubbed = scrubbed.replaceAll(lsMarker, "\u2028").replaceAll(psMarker, "\u2029");
    }
  }
  const afterInline = scrubInlineSensitiveHeaders(scrubbed);
  return includeCredentialJsonKeys ? scrubInlineCredentialAssignments(afterInline) : afterInline;
}

function applyPlainHostFingerprintRedaction(
  text: string,
  mode: RemoteRedactionMode,
  replacer: (raw: string) => string,
  extraUsers?: ReadonlySet<string>,
  activeSentinelExact?: RegExp,
  precomputedUsersOnly = false,
): string {
  let users: ReadonlySet<string> | undefined;
  if (precomputedUsersOnly) {
    users = extraUsers;
  } else {
    const extracted = extractHostUsernames(text);
    if (extracted.length === 0) {
      users = extraUsers;
    } else if (!extraUsers || extraUsers.size === 0) {
      users = new Set<string>(extracted);
    } else {
      const merged = new Set<string>(extracted);
      for (const user of extraUsers) merged.add(user);
      users = merged;
    }
  }
  let result = text.replace(
    URL_CREDENTIAL_IDENTITY,
    (_match, scheme: string, userAt: string, host: string) => scheme + replacer(userAt + host),
  );
  result = redactScpIdentitiesLinear(result, replacer, activeSentinelExact);
  result = redactPgpSignatures(result, replacer)
    .replace(GIT_TRAILER, (match, label: string) => {
      const identity = match.slice(label.length);
      return isAlreadyRedactedToken(identity, activeSentinelExact)
        ? match
        : label + replacer(identity);
    })
    .replace(EMAIL_IDENTITY, replacer)
    .replace(REGIONAL_MIRROR, replacer);
  result = redactHostPathsLinear(result, replacer, activeSentinelExact)
    .replace(HOSTNAME_ASSIGNMENT, (match) =>
      isAlreadyRedactedToken(match, activeSentinelExact) ? match : replacer(match),
    )
    .replace(USER_ENV_ASSIGNMENT, (match) =>
      isAlreadyRedactedToken(match, activeSentinelExact) ? match : replacer(match),
    )
    .replace(UID_IDENTITY_LITERAL, (match, prefix: string, user: string, suffix: string) =>
      isAlreadyRedactedToken(user, activeSentinelExact)
        ? match
        : `${prefix}${replacer(user)}${suffix}`,
    )
    .replace(TZ_ENV_ASSIGNMENT, (match, key: string, quote: string, colon: string, value: string) =>
      SAFE_UTC_TZ_VALUE.test(value) || isAlreadyRedactedToken(value, activeSentinelExact)
        ? match
        : `${key}=${quote}${colon}${replacer(value)}${quote}`,
    )
    // Redact IPv6 literals and full %zone IDs before PRIVATE_FQDN_LITERAL so zone IDs containing
    // private domains (e.g. `[2001:db8::1%25fixture.corp.internal%2Dprivate-zone]`) are never split.
    .replace(
      IPV4_MAPPED_IPV6_LITERAL,
      (
        match,
        dottedIpv4: string | undefined,
        hexHi: string | undefined,
        hexLo: string | undefined,
        offset: number,
        source: string,
      ) => {
        const mappedGroups = parseIpv6To16BitGroups(match);
        if (
          !mappedGroups ||
          mappedGroups[0] !== 0 ||
          mappedGroups[1] !== 0 ||
          mappedGroups[2] !== 0 ||
          mappedGroups[3] !== 0 ||
          mappedGroups[4] !== 0 ||
          mappedGroups[5] !== 0xffff
        ) {
          return match;
        }
        let ipv4 = dottedIpv4;
        if (!ipv4 && hexHi && hexLo) {
          const hi = Number.parseInt(hexHi, 16);
          const lo = Number.parseInt(hexLo, 16);
          ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        }
        if (!ipv4 || SAFE_IPV4_LITERAL.test(ipv4)) {
          return preserveSafeIpv6RedactZone(match, replacer);
        }
        if (PRIVATE_OR_CGNAT_IPV4_LITERAL.test(ipv4) || mode === "strict") {
          return replacer(match);
        }
        const bracketed =
          offset > 0 && source[offset - 1] === "[" && source[offset + match.length] === "]";
        const contextStart = bracketed ? offset - 1 : offset;
        const contextEnd = bracketed ? offset + match.length + 1 : offset + match.length;
        const prefix = source.slice(Math.max(0, contextStart - 32), contextStart);
        const suffix = source.slice(contextEnd, contextEnd + 24);
        if (URL_OR_ENDPOINT_PREFIX_CONTEXT.test(prefix) || CIDR_OR_PORT_SUFFIX.test(suffix)) {
          return replacer(match);
        }
        return preserveSafeIpv6RedactZone(match, replacer);
      },
    )
    .replace(IPV6_LITERAL, (match) => {
      const groups = parseIpv6To16BitGroups(match);
      if (!groups) return match;
      if (isSafeIpv6Groups(groups)) return preserveSafeIpv6RedactZone(match, replacer);
      return replacer(match);
    })
    .replace(LOOPBACK_IPV6_WITH_ZONE_LITERAL, (match, addr: string, zone: string) => {
      const groups = parseIpv6To16BitGroups(addr);
      if (!groups || !isSafeIpv6Groups(groups)) return match;
      return `${addr}%${replacer(zone.slice(1))}`;
    })
    .replace(PRIVATE_FQDN_LITERAL, replacer)
    .replace(IPV4_LITERAL, (match, offset: number, source: string) => {
      if (SAFE_IPV4_LITERAL.test(match)) return match;
      if (offset > 0 && source[offset - 1] === ":") {
        let ipv6Start = offset;
        while (ipv6Start > 0 && /[0-9a-fA-F:]/.test(source[ipv6Start - 1]!)) {
          ipv6Start -= 1;
        }
        if (isCompleteSafeIpv6Literal(source.slice(ipv6Start, offset + match.length))) {
          return match;
        }
      }
      const prefix = source.slice(Math.max(0, offset - 32), offset);
      const suffix = source.slice(offset + match.length, offset + match.length + 24);
      if (URL_OR_ENDPOINT_PREFIX_CONTEXT.test(prefix) || CIDR_OR_PORT_SUFFIX.test(suffix)) {
        return replacer(match);
      }
      if (VERSION_PREFIX_CONTEXT.test(prefix)) return match;
      if (!PRIVATE_OR_CGNAT_IPV4_LITERAL.test(match) && VERSION_PRERELEASE_SUFFIX.test(suffix)) {
        return match;
      }
      if (PRIVATE_OR_CGNAT_IPV4_LITERAL.test(match)) return replacer(match);
      if (mode === "strict") return replacer(match);
      return match;
    })
    .replace(MAC_ADDRESS_LITERAL, (match) =>
      SAFE_MAC_LITERAL.test(match) ? match : replacer(match),
    );
  if (mode === "strict") {
    result = result
      .replace(
        PRETTY_HOSTNAME_PROBE_LABEL,
        (match, label: string, sep: string, rawValue: string) => {
          const { trimmed: value, trailing: trailingWs } = trimTrailingHorizontalWs(rawValue);
          const trimmedDot = stripTrailingDots(value);
          if (
            value.length === 0 ||
            isAlreadyRedactedToken(value, activeSentinelExact) ||
            SAFE_HOST_NAME_EXACT.test(value) ||
            SAFE_IPV4_LITERAL.test(trimmedDot) ||
            isCompleteSafeIpv6Literal(trimmedDot, activeSentinelExact) ||
            (value.startsWith("[") &&
              value.endsWith("]") &&
              (isAlreadyRedactedToken(value.slice(1, -1), activeSentinelExact) ||
                isCompleteSafeIpv6Literal(value.slice(1, -1), activeSentinelExact)))
          ) {
            return match;
          }
          return `${label}${sep}${replacer(value)}${trailingWs}`;
        },
      )
      .replace(
        HOST_PROBE_LABEL,
        (match, label: string, sep: string, host: string, offset: number, source: string) => {
          if (host.startsWith("[") && host.endsWith("]")) {
            const inner = host.slice(1, -1);
            if (
              isAlreadyRedactedToken(inner, activeSentinelExact) ||
              isCompleteSafeIpv6Literal(inner, activeSentinelExact)
            ) {
              return match;
            }
            return `${label}${sep}${replacer(host)}`;
          }
          if (isAlreadyRedactedToken(host, activeSentinelExact) || SAFE_IPV4_LITERAL.test(host)) {
            return match;
          }
          const valueStart = offset + label.length + sep.length;
          let valueEnd = valueStart;
          while (valueEnd < source.length && !/[\s,;)\]]/.test(source[valueEnd]!)) {
            valueEnd += 1;
          }
          const rawCandidate =
            valueEnd > valueStart ? stripTrailingDots(source.slice(valueStart, valueEnd)) : "";
          if (rawCandidate && isCompleteSafeIpv6Literal(rawCandidate, activeSentinelExact)) {
            return match;
          }
          return `${label}${sep}${replacer(host)}`;
        },
      )
      .replace(HOST_MACHINE_ID_LABEL, (match, label: string, sep: string, id: string) =>
        isAlreadyRedactedToken(id, activeSentinelExact) ? match : `${label}${sep}${replacer(id)}`,
      )
      .replace(UNAME_HOSTNAME, (match, kernel: string, ws: string, host: string) =>
        isAlreadyRedactedToken(host, activeSentinelExact)
          ? match
          : `${kernel}${ws}${replacer(host)}`,
      )
      .replace(JSON_TIMEZONE_FIELD, (match, prefix: string, value: string, suffix: string) =>
        SAFE_UTC_TZ_VALUE.test(value) || isAlreadyRedactedToken(value, activeSentinelExact)
          ? match
          : `${prefix}${replacer(value)}${suffix}`,
      )
      .replace(IANA_TIMEZONE, replacer)
      .replace(UTC_GMT_OFFSET, (match, offsetValue: string) =>
        ZERO_UTC_OFFSET.test(offsetValue) ? match : replacer(match),
      );
  }
  if (users && users.size > 0) {
    result = result.replace(USER_CANDIDATE_TOKEN, (token, offset: number, source: string) => {
      if (!users.has(token) || isAlreadyRedactedToken(token, activeSentinelExact)) {
        return token;
      }
      const before = offset > 0 ? source[offset - 1] : "";
      const after = source[offset + token.length] ?? "";
      if (
        (before === "\u0001" && after === "\u0002") ||
        (before === "⟦" && (after === "⟧" || after === "#")) ||
        (before === "[" && after === "]" && token === "redacted-secret")
      ) {
        return token;
      }
      return replacer(token);
    });
  }
  if (mode === "strict" && !activeSentinelExact) {
    result = scrubGatewayCredentialsLinear(result, { includeCredentialJsonKeys: true });
  }
  return result;
}

const VERSION_FIELD_KEY = /(?:^|[_-])(?:version|ver|semver|release)$/i;
const EXACT_IPV4_PATTERN = new RegExp(`^${IPV4_CORE}$`);
const JSON_STRUCTURAL_TOKEN = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/g;
const JSON_NUMBER_LITERAL = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const JSON_NUMERIC_LINE_SUFFIX_STICKY = /[^\S\r\n]*(?:[,}\]\r\n]|$)/y;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "default",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);
const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const RESTRICTED_ASI_KEYWORDS = new Set(["return", "throw", "break", "continue", "yield"]);
const BINARY_CONTINUATION_KEYWORDS = new Set(["in", "instanceof", "as", "satisfies"]);
const UNIFIED_HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(?: |$)/;
const GIT_DIFF_NEXT_HEADER_RE =
  /^(?:old mode |new mode |deleted file mode |new file mode |copy from |copy to |rename from |rename to |similarity index |dissimilarity index |index [0-9a-f]{4,}\.\.[0-9a-f]{4,}|--- |Binary files |GIT binary patch|@@ -\d)/;
const GIT_DIFF_PREAMBLE_LINE_RE =
  /^(?:old mode |new mode |deleted file mode |new file mode |copy from |copy to |rename from |rename to |similarity index |dissimilarity index |index [0-9a-f]{4,}\.\.[0-9a-f]{4,}|--- |\+\+\+ |Binary files |GIT binary patch)/;
const REGEX_OPERATOR_CHARS = "=[,;:!&|?+-*%~^<>";
const REGEX_VALID_AFTER_FLAGS = /[;,[)\]}?:.&|!+*/%^~<>=-]/;
const REGEX_FLAG_CHAR = /[dgimsuvy]/;
const JS_LINE_TERMINATOR = /[\r\n\u2028\u2029]/;
const JS_HORIZONTAL_WS = /[^\S\r\n\u2028\u2029]/;
const RUST_LIFETIME_LOOKAHEAD = /^'[A-Za-z_]\w*(?:[\s>,:);]|$)/;

type ParenKind = "control" | "catch" | "fn_decl" | "fn_expr" | "expr";
type FnHeaderState =
  | "none"
  | "decl_wait_name"
  | "decl_has_name"
  | "expr"
  | "class_decl_wait_name"
  | "class_decl"
  | "class_expr"
  | "arrow";

interface BraceEntry {
  readonly insideIsStatements: boolean;
  readonly afterCloseAllowsRegex: boolean;
  readonly parenDepth: number;
}

interface LexStreamState {
  inBlockComment: boolean;
  sawStrayBlockCommentClose: boolean;
  sawAmbiguousStrayCloseRegex: boolean;
  newlineAfterToken: boolean;
  regexAllowed: boolean;
  stmtStart: boolean;
  pendingAsyncStmtStart: boolean;
  pendingExportDefault: boolean;
  fnHeaderState: FnHeaderState;
  nextBraceOverride: "block" | "expr" | null;
  nextBraceOverrideDepth: number;
  inTsReturnType: boolean;
  prevSigChar: string | null;
  prevWord: string;
  prevPrevWord: string;
  parenStack: ParenKind[];
  braceStack: BraceEntry[];
  minParenDepth: number;
  minBraceDepth: number;
}

function createLexStreamState(): LexStreamState {
  return {
    inBlockComment: false,
    sawStrayBlockCommentClose: false,
    sawAmbiguousStrayCloseRegex: false,
    newlineAfterToken: false,
    regexAllowed: true,
    stmtStart: true,
    pendingAsyncStmtStart: false,
    pendingExportDefault: false,
    fnHeaderState: "none",
    nextBraceOverride: null,
    nextBraceOverrideDepth: 0,
    inTsReturnType: false,
    prevSigChar: null,
    prevWord: "",
    prevPrevWord: "",
    parenStack: [],
    braceStack: [],
    minParenDepth: 0,
    minBraceDepth: 0,
  };
}

function resetLexStreamState(state: LexStreamState): void {
  state.inBlockComment = false;
  state.sawStrayBlockCommentClose = false;
  state.sawAmbiguousStrayCloseRegex = false;
  state.newlineAfterToken = false;
  state.regexAllowed = true;
  state.stmtStart = true;
  state.pendingAsyncStmtStart = false;
  state.pendingExportDefault = false;
  state.fnHeaderState = "none";
  state.nextBraceOverride = null;
  state.nextBraceOverrideDepth = 0;
  state.inTsReturnType = false;
  state.prevSigChar = null;
  state.prevWord = "";
  state.prevPrevWord = "";
  state.parenStack.length = 0;
  state.braceStack.length = 0;
  state.minParenDepth = 0;
  state.minBraceDepth = 0;
}

function readLineRange(
  text: string,
  start: number,
): { readonly end: number; readonly nextStart: number } {
  let end = start;
  while (end < text.length && text[end] !== "\r" && text[end] !== "\n") {
    end += 1;
  }
  const nextStart =
    end < text.length
      ? text[end] === "\r" && text[end + 1] === "\n"
        ? end + 2
        : end + 1
      : text.length;
  return { end, nextStart };
}

function scanCQuotedPathEnd(line: string, openQuoteIdx: number): number {
  let i = openQuoteIdx + 1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      if (i + 1 >= line.length) return -1;
      i += 2;
      continue;
    }
    if (ch === '"') return i;
    i += 1;
  }
  return -1;
}

function matchGitDiffAbHeader(line: string): boolean {
  if (!line.startsWith("diff --git ")) return false;
  const p = 11;
  const n = line.length;
  if (line.startsWith('"a/', p)) {
    const closeA = scanCQuotedPathEnd(line, p);
    if (closeA <= p + 3 || closeA + 2 >= n || line[closeA + 1] !== " ") return false;
    const rhs = closeA + 2;
    if (line.startsWith('"b/', rhs)) {
      return scanCQuotedPathEnd(line, rhs) === n - 1 && n - 1 > rhs + 3;
    }
    return line.startsWith("b/", rhs) && n > rhs + 2;
  }
  if (line.startsWith("a/", p)) {
    const unq = line.indexOf(" b/", p + 3);
    if (unq !== -1 && unq + 3 < n) return true;
    const q = line.indexOf(' "b/', p + 3);
    if (q !== -1) {
      const closeB = scanCQuotedPathEnd(line, q + 1);
      return closeB === n - 1 && closeB > q + 4;
    }
  }
  return false;
}

function isGitDiffHeaderLine(
  text: string,
  pos: number,
  lineEnd: number,
  nextLineStart: number,
): boolean {
  if (!text.startsWith("diff --git ", pos)) return false;
  if (matchGitDiffAbHeader(text.slice(pos, lineEnd))) return true;
  if (nextLineStart < text.length) {
    const nextLine = readLineRange(text, nextLineStart);
    return GIT_DIFF_NEXT_HEADER_RE.test(text.slice(nextLineStart, nextLine.end));
  }
  return false;
}

function startsAsUnifiedDiff(text: string): boolean {
  if (text.length === 0) return false;
  let pos = 0;
  while (pos < text.length) {
    const { end: lineEnd, nextStart: nextLineStart } = readLineRange(text, pos);
    const line = text.slice(pos, lineEnd);
    if (
      isGitDiffHeaderLine(text, pos, lineEnd, nextLineStart) ||
      UNIFIED_HUNK_HEADER_RE.test(line)
    ) {
      return true;
    }
    if (!GIT_DIFF_PREAMBLE_LINE_RE.test(line)) {
      return false;
    }
    pos = nextLineStart;
  }
  return false;
}

function isUnifiedDiffHeaderLine(
  text: string,
  pos: number,
  lineEnd: number,
  nextLineStart: number,
): boolean {
  if (text.startsWith("@@ ", pos)) {
    return UNIFIED_HUNK_HEADER_RE.test(text.slice(pos, lineEnd));
  }
  return isGitDiffHeaderLine(text, pos, lineEnd, nextLineStart);
}

function isCandidateHeaderlessDiff(text: string): boolean {
  let pos = 0;
  let hasSignLine = false;
  while (pos < text.length) {
    const { end: lineEnd, nextStart: nextLineStart } = readLineRange(text, pos);
    if (lineEnd > pos) {
      const ch = text[pos]!;
      if (ch === "+" || ch === "-") {
        hasSignLine = true;
      } else if (ch !== " " && ch !== "\\") {
        return false;
      }
    }
    pos = nextLineStart;
  }
  return hasSignLine;
}

function appendMergedLineSpans(
  target: Array<readonly [number, number]>,
  a: ReadonlyArray<readonly [number, number]>,
  b: ReadonlyArray<readonly [number, number]>,
): void {
  let ia = 0;
  let ib = 0;
  let curStart = -1;
  let curEnd = -1;
  const pushInterval = (start: number, end: number) => {
    if (curStart === -1) {
      curStart = start;
      curEnd = end;
    } else if (start <= curEnd) {
      if (end > curEnd) curEnd = end;
    } else {
      target.push([curStart, curEnd]);
      curStart = start;
      curEnd = end;
    }
  };
  while (ia < a.length && ib < b.length) {
    const sa = a[ia]!;
    const sb = b[ib]!;
    if (sa[0] <= sb[0]) {
      pushInterval(sa[0], sa[1]);
      ia += 1;
    } else {
      pushInterval(sb[0], sb[1]);
      ib += 1;
    }
  }
  while (ia < a.length) {
    const sa = a[ia]!;
    pushInterval(sa[0], sa[1]);
    ia += 1;
  }
  while (ib < b.length) {
    const sb = b[ib]!;
    pushInterval(sb[0], sb[1]);
    ib += 1;
  }
  if (curStart !== -1) {
    target.push([curStart, curEnd]);
  }
}

function scanLexLineSegment(
  text: string,
  segStart: number,
  lineEnd: number,
  state: LexStreamState,
  outSpans: Array<readonly [number, number]> | null,
): void {
  state.minParenDepth = state.parenStack.length;
  state.minBraceDepth = state.braceStack.length;
  let i = segStart;
  let noBacktickCloseUntil = -1;
  let noRegexRetryUntil = -1;

  const finishLine = () => {
    if (state.prevSigChar !== null) {
      state.newlineAfterToken = true;
    }
  };

  if (state.inBlockComment) {
    let k = i;
    let closeIdx = -1;
    while (k < lineEnd) {
      if (text[k] === "*" && k + 1 < lineEnd && text[k + 1] === "/") {
        closeIdx = k;
        break;
      }
      k += 1;
    }
    if (closeIdx !== -1) {
      if (outSpans) outSpans.push([i, closeIdx + 2]);
      state.inBlockComment = false;
      i = closeIdx + 2;
    } else {
      if (outSpans && lineEnd > i) outSpans.push([i, lineEnd]);
      finishLine();
      return;
    }
  }

  const clearPendingNonTsBrace = () => {
    if (!state.inTsReturnType) {
      state.nextBraceOverride = null;
    }
  };

  let firstNonWsIdx = -1;
  while (i < lineEnd) {
    const ch = text[i]!;
    if (ch === "\u2028" || ch === "\u2029") {
      finishLine();
      i += 1;
      continue;
    }
    if (JS_HORIZONTAL_WS.test(ch)) {
      i += 1;
      continue;
    }
    if (firstNonWsIdx === -1) firstNonWsIdx = i;
    if (
      ch === "/" &&
      i + 1 < lineEnd &&
      text[i + 1] === "/" &&
      !(i > segStart && text[i - 1] === ":")
    ) {
      if (i > segStart && text[i - 1] === "*") {
        state.sawStrayBlockCommentClose = true;
      }
      let commentEnd = i + 2;
      while (
        commentEnd < lineEnd &&
        text[commentEnd] !== "\u2028" &&
        text[commentEnd] !== "\u2029"
      ) {
        commentEnd += 1;
      }
      if (outSpans) outSpans.push([i, commentEnd]);
      finishLine();
      if (commentEnd < lineEnd) {
        i = commentEnd + 1;
        continue;
      }
      return;
    }
    if (ch === "/" && i + 1 < lineEnd && text[i + 1] === "*") {
      if (i > segStart && text[i - 1] === "*") {
        state.sawStrayBlockCommentClose = true;
      }
      let k = i + 2;
      let closeIdx = -1;
      let sawCommentLineTerminator = false;
      while (k < lineEnd) {
        const inner = text[k]!;
        if (inner === "\u2028" || inner === "\u2029") {
          sawCommentLineTerminator = true;
        }
        if (inner === "*" && k + 1 < lineEnd && text[k + 1] === "/") {
          closeIdx = k;
          break;
        }
        k += 1;
      }
      if (closeIdx !== -1) {
        if (outSpans) outSpans.push([i, closeIdx + 2]);
        if (sawCommentLineTerminator) finishLine();
        i = closeIdx + 2;
      } else {
        if (outSpans) outSpans.push([i, lineEnd]);
        state.inBlockComment = true;
        finishLine();
        return;
      }
      continue;
    }
    if (state.newlineAfterToken) {
      state.newlineAfterToken = false;
      const topBrace = state.braceStack.at(-1);
      const inStmtContext =
        topBrace === undefined
          ? state.parenStack.length === 0
          : topBrace.insideIsStatements && state.parenStack.length === topBrace.parenDepth;
      if (inStmtContext) {
        const isRestrictedAsi = RESTRICTED_ASI_KEYWORDS.has(state.prevWord);
        const inPendingHeader =
          state.fnHeaderState !== "none" ||
          state.prevWord === "export" ||
          state.pendingExportDefault ||
          (state.nextBraceOverride !== null && !state.inTsReturnType) ||
          (state.nextBraceOverride !== null && state.inTsReturnType && ch === "{");
        let triggersExprEndAsi = false;
        if (!inPendingHeader && !state.regexAllowed && !state.stmtStart) {
          if (
            ch === "{" ||
            ch === '"' ||
            ch === "'" ||
            ch === "!" ||
            ch === "~" ||
            /[0-9]/.test(ch) ||
            (ch === "+" && i + 1 < lineEnd && text[i + 1] === "+") ||
            (ch === "-" && i + 1 < lineEnd && text[i + 1] === "-")
          ) {
            triggersExprEndAsi = true;
          } else if (/[A-Za-z_$]/.test(ch)) {
            let peekEnd = i + 1;
            while (peekEnd < lineEnd && /[A-Za-z0-9_$]/.test(text[peekEnd]!)) {
              peekEnd += 1;
            }
            const nextWord = text.slice(i, peekEnd);
            if (!BINARY_CONTINUATION_KEYWORDS.has(nextWord)) {
              triggersExprEndAsi = true;
            }
          }
        }
        if (isRestrictedAsi || triggersExprEndAsi) {
          state.stmtStart = true;
          state.regexAllowed = true;
          state.nextBraceOverride = null;
          state.inTsReturnType = false;
          state.fnHeaderState = "none";
          state.pendingAsyncStmtStart = false;
          state.pendingExportDefault = false;
          state.prevPrevWord = "";
          state.prevWord = "";
        }
      }
    }
    if (ch === "`") {
      clearPendingNonTsBrace();
      state.fnHeaderState = "none";
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      if (i >= noBacktickCloseUntil) {
        let j = i + 1;
        let closed = false;
        while (j < lineEnd) {
          const inner = text[j]!;
          if (inner === "\\") {
            if (j + 1 >= lineEnd) {
              j += 1;
              break;
            }
            j += 2;
            continue;
          }
          if (inner === "`") {
            if (outSpans) outSpans.push([i, j + 1]);
            i = j + 1;
            state.regexAllowed = false;
            state.stmtStart = false;
            state.prevSigChar = '"';
            state.prevWord = "";
            state.prevPrevWord = "";
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) continue;
        noBacktickCloseUntil = j;
      }
      state.regexAllowed = false;
      state.stmtStart = false;
      state.prevSigChar = "`";
      state.prevWord = "";
      state.prevPrevWord = "";
      i += 1;
      continue;
    }
    if (
      ch === "/" &&
      i + 1 < lineEnd &&
      text[i + 1] !== "/" &&
      text[i + 1] !== "*" &&
      state.regexAllowed &&
      i >= noRegexRetryUntil
    ) {
      let k = i + 1;
      let inCharClass = false;
      let closingSlash = -1;
      while (k < lineEnd) {
        const inner = text[k]!;
        if (inner === "\\") {
          if (k + 1 >= lineEnd) {
            k += 1;
            break;
          }
          k += 2;
          continue;
        }
        if (JS_LINE_TERMINATOR.test(inner)) {
          break;
        }
        if (inCharClass) {
          if (inner === "]") inCharClass = false;
          k += 1;
          continue;
        }
        if (inner === "[") {
          inCharClass = true;
          k += 1;
          continue;
        }
        if (inner === "/") {
          closingSlash = k;
          break;
        }
        k += 1;
      }
      if (closingSlash !== -1) {
        let f = closingSlash + 1;
        let seenFlags = "";
        let validFlags = true;
        while (f < lineEnd && REGEX_FLAG_CHAR.test(text[f]!)) {
          const flag = text[f]!;
          if (seenFlags.includes(flag)) {
            validFlags = false;
            break;
          }
          seenFlags += flag;
          f += 1;
        }
        const afterCh = f < lineEnd ? text[f] : undefined;
        let validAfter = validFlags;
        if (validAfter && afterCh !== undefined && !REGEX_VALID_AFTER_FLAGS.test(afterCh)) {
          if (JS_LINE_TERMINATOR.test(afterCh)) {
            validAfter = true;
          } else if (JS_HORIZONTAL_WS.test(afterCh)) {
            let nextNonWs = f;
            while (nextNonWs < lineEnd && JS_HORIZONTAL_WS.test(text[nextNonWs]!)) {
              nextNonWs += 1;
            }
            if (nextNonWs < lineEnd && !JS_LINE_TERMINATOR.test(text[nextNonWs]!)) {
              const nextCh = text[nextNonWs]!;
              if (!REGEX_VALID_AFTER_FLAGS.test(nextCh)) {
                if (/[A-Za-z_$]/.test(nextCh)) {
                  let kwEnd = nextNonWs + 1;
                  while (kwEnd < lineEnd && /[A-Za-z0-9_$]/.test(text[kwEnd]!)) {
                    kwEnd += 1;
                  }
                  validAfter = BINARY_CONTINUATION_KEYWORDS.has(text.slice(nextNonWs, kwEnd));
                } else {
                  validAfter = false;
                }
              }
            }
          } else {
            validAfter = false;
          }
        }
        if (validAfter) {
          if (i > segStart && text[i - 1] === "*" && i - 1 === firstNonWsIdx) {
            state.sawAmbiguousStrayCloseRegex = true;
          }
          if (outSpans) outSpans.push([i, f]);
          i = f;
          clearPendingNonTsBrace();
          state.fnHeaderState = "none";
          state.pendingAsyncStmtStart = false;
          state.pendingExportDefault = false;
          state.regexAllowed = false;
          state.stmtStart = false;
          state.prevSigChar = "/";
          state.prevWord = "";
          state.prevPrevWord = "";
          continue;
        }
        noRegexRetryUntil = Math.max(noRegexRetryUntil, f);
      } else {
        noRegexRetryUntil = Math.max(noRegexRetryUntil, k);
      }
      if (i > segStart && text[i - 1] === "*") {
        state.sawStrayBlockCommentClose = true;
      }
      clearPendingNonTsBrace();
      state.fnHeaderState = "none";
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.regexAllowed = true;
      state.stmtStart = false;
      state.prevSigChar = "/";
      state.prevWord = "";
      state.prevPrevWord = "";
      i += 1;
      continue;
    }
    if (
      ch === "'" &&
      i > segStart &&
      (/[A-Za-z0-9]/.test(text[i - 1]!) ||
        ((text[i - 1] === "<" || text[i - 1] === "&") &&
          RUST_LIFETIME_LOOKAHEAD.test(text.slice(i, Math.min(lineEnd, i + 32)))))
    ) {
      clearPendingNonTsBrace();
      state.fnHeaderState = "none";
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.regexAllowed = false;
      state.stmtStart = false;
      state.prevSigChar = "'";
      state.prevWord = "";
      state.prevPrevWord = "";
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      clearPendingNonTsBrace();
      state.fnHeaderState = "none";
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      let j = i + 1;
      let closed = false;
      while (j < lineEnd) {
        const inner = text[j]!;
        if (inner === "\\") {
          if (j + 1 >= lineEnd) {
            j += 1;
            break;
          }
          j += 2;
          continue;
        }
        if (inner === ch) {
          if (outSpans) outSpans.push([i, j + 1]);
          i = j + 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) {
        if (outSpans) outSpans.push([i, j]);
        i = j;
      }
      state.regexAllowed = false;
      state.stmtStart = false;
      state.prevSigChar = '"';
      state.prevWord = "";
      state.prevPrevWord = "";
      continue;
    }
    if (ch === "=" && i + 1 < lineEnd && text[i + 1] === ">") {
      clearPendingNonTsBrace();
      state.fnHeaderState = "arrow";
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.stmtStart = false;
      state.regexAllowed = true;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = ">";
      i += 2;
      continue;
    }
    if (ch === "(") {
      clearPendingNonTsBrace();
      if (state.fnHeaderState === "decl_has_name") {
        state.parenStack.push("fn_decl");
        state.fnHeaderState = "none";
      } else if (state.fnHeaderState === "decl_wait_name" || state.fnHeaderState === "expr") {
        state.parenStack.push("fn_expr");
        state.fnHeaderState = "none";
      } else if (
        CONTROL_PAREN_KEYWORDS.has(state.prevWord) ||
        (state.prevWord === "await" && state.prevPrevWord === "for")
      ) {
        state.parenStack.push("control");
        state.fnHeaderState = "none";
      } else if (state.prevWord === "catch" || state.prevWord === "switch") {
        state.parenStack.push("catch");
        state.fnHeaderState = "none";
      } else {
        state.parenStack.push("expr");
        if (state.fnHeaderState === "arrow") {
          state.fnHeaderState = "none";
        }
      }
      state.regexAllowed = true;
      state.stmtStart = false;
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = "(";
      i += 1;
      continue;
    }
    if (ch === ")") {
      const tag = state.parenStack.pop() ?? "expr";
      if (state.parenStack.length < state.minParenDepth) {
        state.minParenDepth = state.parenStack.length;
      }
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.inTsReturnType = false;
      if (tag === "control") {
        state.regexAllowed = true;
        state.stmtStart = true;
        state.nextBraceOverride = "block";
        state.nextBraceOverrideDepth = state.braceStack.length;
      } else if (tag === "catch" || tag === "fn_decl") {
        state.regexAllowed = false;
        state.stmtStart = false;
        state.nextBraceOverride = "block";
        state.nextBraceOverrideDepth = state.braceStack.length;
      } else if (tag === "fn_expr") {
        state.regexAllowed = false;
        state.stmtStart = false;
        state.nextBraceOverride = "expr";
        state.nextBraceOverrideDepth = state.braceStack.length;
      } else {
        state.regexAllowed = false;
        state.stmtStart = false;
        state.nextBraceOverride = null;
      }
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = ")";
      i += 1;
      continue;
    }
    if (ch === "{") {
      let insideIsStatements: boolean;
      let afterCloseAllowsRegex: boolean;
      if (state.fnHeaderState === "arrow") {
        insideIsStatements = true;
        afterCloseAllowsRegex = false;
        state.fnHeaderState = "none";
        state.nextBraceOverride = null;
        state.inTsReturnType = false;
      } else if (
        state.fnHeaderState === "class_expr" ||
        state.fnHeaderState === "class_decl_wait_name"
      ) {
        insideIsStatements = false;
        afterCloseAllowsRegex = false;
        state.fnHeaderState = "none";
        state.nextBraceOverride = null;
        state.inTsReturnType = false;
      } else if (state.fnHeaderState === "class_decl") {
        insideIsStatements = false;
        afterCloseAllowsRegex = true;
        state.fnHeaderState = "none";
        state.nextBraceOverride = null;
        state.inTsReturnType = false;
      } else if (
        state.prevSigChar === ":" &&
        state.nextBraceOverride !== null &&
        state.braceStack.length === state.nextBraceOverrideDepth
      ) {
        insideIsStatements = false;
        afterCloseAllowsRegex = false;
      } else if (
        state.nextBraceOverride !== null &&
        state.braceStack.length === state.nextBraceOverrideDepth
      ) {
        insideIsStatements = true;
        afterCloseAllowsRegex = state.nextBraceOverride === "block";
        state.nextBraceOverride = null;
        state.inTsReturnType = false;
      } else {
        const isBlock =
          state.stmtStart ||
          state.prevWord === "else" ||
          state.prevWord === "do" ||
          state.prevWord === "try" ||
          state.prevWord === "finally";
        insideIsStatements = isBlock;
        afterCloseAllowsRegex = isBlock;
      }
      state.braceStack.push({
        insideIsStatements,
        afterCloseAllowsRegex,
        parenDepth: state.parenStack.length,
      });
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.regexAllowed = true;
      state.stmtStart = insideIsStatements;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = "{";
      i += 1;
      continue;
    }
    if (ch === "}") {
      const popped = state.braceStack.pop();
      if (state.braceStack.length < state.minBraceDepth) {
        state.minBraceDepth = state.braceStack.length;
      }
      const afterRegex = popped ? popped.afterCloseAllowsRegex : true;
      if (
        state.nextBraceOverride !== null &&
        state.braceStack.length < state.nextBraceOverrideDepth
      ) {
        state.nextBraceOverride = null;
        state.inTsReturnType = false;
      }
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.fnHeaderState = "none";
      state.regexAllowed = afterRegex;
      state.stmtStart = afterRegex;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = "}";
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let wEnd = i + 1;
      while (wEnd < lineEnd && /[A-Za-z0-9_$]/.test(text[wEnd]!)) {
        wEnd += 1;
      }
      const word = text.slice(i, wEnd);
      if (state.prevSigChar === ".") {
        clearPendingNonTsBrace();
        state.pendingAsyncStmtStart = false;
        state.pendingExportDefault = false;
        state.prevPrevWord = "";
        state.prevWord = "";
        state.regexAllowed = false;
        state.stmtStart = false;
      } else if (state.fnHeaderState === "decl_wait_name") {
        if (state.prevWord === "function" || state.prevSigChar === "*") {
          state.fnHeaderState = "decl_has_name";
        }
        state.pendingAsyncStmtStart = false;
        state.pendingExportDefault = false;
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
        state.regexAllowed = false;
        state.stmtStart = false;
      } else if (state.fnHeaderState === "decl_has_name") {
        state.pendingAsyncStmtStart = false;
        state.pendingExportDefault = false;
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
        state.regexAllowed = false;
        state.stmtStart = false;
      } else if (state.fnHeaderState === "class_decl_wait_name") {
        state.fnHeaderState = "class_decl";
        state.pendingAsyncStmtStart = false;
        state.pendingExportDefault = false;
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
        state.regexAllowed = false;
        state.stmtStart = false;
      } else if (
        state.fnHeaderState === "expr" ||
        state.fnHeaderState === "class_decl" ||
        state.fnHeaderState === "class_expr"
      ) {
        state.pendingAsyncStmtStart = false;
        state.pendingExportDefault = false;
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
        state.regexAllowed = false;
        state.stmtStart = false;
      } else if (word === "default" && state.prevWord === "export") {
        clearPendingNonTsBrace();
        state.pendingExportDefault = true;
        state.pendingAsyncStmtStart = false;
        state.fnHeaderState = "none";
        state.stmtStart = false;
        state.regexAllowed = true;
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
      } else if (word === "async") {
        clearPendingNonTsBrace();
        state.pendingAsyncStmtStart =
          state.stmtStart || state.prevWord === "export" || state.pendingExportDefault;
        state.fnHeaderState = "none";
        state.stmtStart = false;
        state.regexAllowed = false;
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
      } else if (word === "function") {
        clearPendingNonTsBrace();
        if (state.pendingExportDefault) {
          state.fnHeaderState = "decl_has_name";
        } else {
          const isDecl =
            state.stmtStart || state.pendingAsyncStmtStart || state.prevWord === "export";
          state.fnHeaderState = isDecl ? "decl_wait_name" : "expr";
        }
        state.pendingAsyncStmtStart = false;
        state.pendingExportDefault = false;
        state.stmtStart = false;
        state.regexAllowed = false;
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
      } else if (word === "class") {
        clearPendingNonTsBrace();
        if (state.pendingExportDefault) {
          state.fnHeaderState = "class_decl";
        } else {
          const isDecl = state.stmtStart || state.prevWord === "export";
          state.fnHeaderState = isDecl ? "class_decl_wait_name" : "class_expr";
        }
        state.pendingAsyncStmtStart = false;
        state.pendingExportDefault = false;
        state.stmtStart = false;
        state.regexAllowed = false;
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
      } else {
        clearPendingNonTsBrace();
        state.fnHeaderState = "none";
        state.pendingAsyncStmtStart = false;
        state.pendingExportDefault = false;
        state.stmtStart = word === "else" || word === "do";
        state.regexAllowed = REGEX_PRECEDING_KEYWORDS.has(word);
        state.prevPrevWord = state.prevWord;
        state.prevWord = word;
      }
      state.prevSigChar = text[wEnd - 1]!;
      i = wEnd;
      continue;
    }
    if (
      (ch === "+" && i + 1 < lineEnd && text[i + 1] === "+") ||
      (ch === "-" && i + 1 < lineEnd && text[i + 1] === "-")
    ) {
      clearPendingNonTsBrace();
      state.fnHeaderState = "none";
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.regexAllowed = false;
      state.stmtStart = false;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = ch;
      i += 2;
      continue;
    }
    if (
      ch === "*" &&
      (state.fnHeaderState === "decl_wait_name" ||
        state.fnHeaderState === "decl_has_name" ||
        state.fnHeaderState === "expr")
    ) {
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = "*";
      i += 1;
      continue;
    }
    if (ch === ";") {
      state.stmtStart = true;
      state.regexAllowed = true;
      state.nextBraceOverride = null;
      state.inTsReturnType = false;
      state.fnHeaderState = "none";
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = ";";
      i += 1;
      continue;
    }
    if (ch === ":" && state.nextBraceOverride !== null && state.prevSigChar === ")") {
      state.inTsReturnType = true;
      state.regexAllowed = true;
      state.stmtStart = false;
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = ":";
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch) || ch === "]" || ch === ".") {
      clearPendingNonTsBrace();
      if (state.fnHeaderState === "arrow") state.fnHeaderState = "none";
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.regexAllowed = false;
      state.stmtStart = false;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = ch;
      i += 1;
      continue;
    }
    if (ch === "/" || REGEX_OPERATOR_CHARS.includes(ch)) {
      if (ch === "/" && i > segStart && text[i - 1] === "*") {
        state.sawStrayBlockCommentClose = true;
      }
      clearPendingNonTsBrace();
      if (state.fnHeaderState === "arrow") {
        state.fnHeaderState = "none";
      }
      state.pendingAsyncStmtStart = false;
      state.pendingExportDefault = false;
      state.regexAllowed = true;
      state.stmtStart = false;
      state.prevPrevWord = "";
      state.prevWord = "";
      state.prevSigChar = ch;
      i += 1;
      continue;
    }
    clearPendingNonTsBrace();
    state.fnHeaderState = "none";
    state.pendingAsyncStmtStart = false;
    state.pendingExportDefault = false;
    state.stmtStart = false;
    state.prevPrevWord = "";
    state.prevWord = "";
    state.prevSigChar = ch;
    i += 1;
  }
  finishLine();
}

function scanPlainSourceSpans(text: string): {
  readonly spans: Array<readonly [number, number]>;
  readonly isDiff: false;
} {
  const spans: Array<readonly [number, number]> = [];
  const state = createLexStreamState();
  let pos = 0;
  while (pos < text.length) {
    const { end: lineEnd, nextStart: nextLineStart } = readLineRange(text, pos);
    scanLexLineSegment(text, pos, lineEnd, state, spans);
    pos = nextLineStart;
  }
  return { spans, isDiff: false };
}

function lexScalarFieldsEqual(a: LexStreamState, b: LexStreamState): boolean {
  return (
    a.inBlockComment === b.inBlockComment &&
    a.newlineAfterToken === b.newlineAfterToken &&
    a.regexAllowed === b.regexAllowed &&
    a.stmtStart === b.stmtStart &&
    a.pendingAsyncStmtStart === b.pendingAsyncStmtStart &&
    a.pendingExportDefault === b.pendingExportDefault &&
    a.fnHeaderState === b.fnHeaderState &&
    a.nextBraceOverride === b.nextBraceOverride &&
    a.nextBraceOverrideDepth === b.nextBraceOverrideDepth &&
    a.inTsReturnType === b.inTsReturnType &&
    a.prevSigChar === b.prevSigChar &&
    a.prevWord === b.prevWord &&
    a.prevPrevWord === b.prevPrevWord &&
    a.parenStack.length === b.parenStack.length &&
    a.braceStack.length === b.braceStack.length
  );
}

function braceEntryEqual(a: BraceEntry, b: BraceEntry): boolean {
  return (
    a.insideIsStatements === b.insideIsStatements &&
    a.afterCloseAllowsRegex === b.afterCloseAllowsRegex &&
    a.parenDepth === b.parenDepth
  );
}

function mergeRegionPlainSpansIntoTail(
  spans: Array<readonly [number, number]>,
  tailStartIdx: number,
  plainRegionSpans: ReadonlyArray<readonly [number, number]>,
): void {
  if (plainRegionSpans.length === 0) return;
  const diffTail = spans.splice(tailStartIdx);
  appendMergedLineSpans(spans, diffTail, plainRegionSpans);
}

function collectQuotedStringSpansLinear(text: string): {
  readonly spans: Array<readonly [number, number]>;
  readonly isDiff: boolean;
} {
  const startedAsUnifiedDiff = startsAsUnifiedDiff(text);
  if (!startedAsUnifiedDiff && !isCandidateHeaderlessDiff(text)) {
    return scanPlainSourceSpans(text);
  }
  const spans: Array<readonly [number, number]> = [];
  const plusState = createLexStreamState();
  const minusState = createLexStreamState();
  const plainState = startedAsUnifiedDiff ? null : createLexStreamState();
  let divergedPlainSpans: Array<readonly [number, number]> = [];
  let divergedRegionSpanIdx = 0;
  let commonParenPrefix = 0;
  let commonBracePrefix = 0;
  let mismatchParenIdx = -1;
  let mismatchBraceIdx = -1;
  let streamsConverged = true;
  let hadConfirmedDiffRegion = false;
  let currentRegionHadDiffLine = false;
  let hadUnconfirmedStrayClose = false;
  let plainFallbackMode: "none" | "merge" = "none";
  let pos = 0;
  while (pos < text.length) {
    const { end: lineEnd, nextStart: nextLineStart } = readLineRange(text, pos);
    if (startedAsUnifiedDiff && isUnifiedDiffHeaderLine(text, pos, lineEnd, nextLineStart)) {
      resetLexStreamState(plusState);
      resetLexStreamState(minusState);
      pos = nextLineStart;
      continue;
    }
    if (plainState !== null && streamsConverged && plainFallbackMode === "none") {
      divergedRegionSpanIdx = spans.length;
      divergedPlainSpans = [];
      currentRegionHadDiffLine = false;
    }
    const wasDivergentBlockComment = plusState.inBlockComment !== minusState.inBlockComment;
    const isPlusCommentOnlyMinusLine =
      plainState !== null &&
      pos < lineEnd &&
      plusState.inBlockComment &&
      !minusState.inBlockComment &&
      text[pos] === "-";
    plusState.sawStrayBlockCommentClose = false;
    minusState.sawStrayBlockCommentClose = false;
    plusState.sawAmbiguousStrayCloseRegex = false;
    minusState.sawAmbiguousStrayCloseRegex = false;
    plusState.minParenDepth = plusState.parenStack.length;
    plusState.minBraceDepth = plusState.braceStack.length;
    minusState.minParenDepth = minusState.parenStack.length;
    minusState.minBraceDepth = minusState.braceStack.length;
    if (plainState !== null) {
      plainState.minParenDepth = plainState.parenStack.length;
      plainState.minBraceDepth = plainState.braceStack.length;
    }
    const diffLineSpans: Array<readonly [number, number]> = [];
    const isPlusLine = pos < lineEnd && text[pos] === "+";
    const isMinusLine = pos < lineEnd && text[pos] === "-";
    if (isPlusLine || isMinusLine) {
      currentRegionHadDiffLine = true;
    }
    if (isPlusLine) {
      scanLexLineSegment(text, pos + 1, lineEnd, plusState, diffLineSpans);
    } else if (isMinusLine) {
      scanLexLineSegment(text, pos + 1, lineEnd, minusState, diffLineSpans);
    } else {
      const plusSpans: Array<readonly [number, number]> = [];
      const minusSpans: Array<readonly [number, number]> = [];
      scanLexLineSegment(text, pos, lineEnd, plusState, plusSpans);
      scanLexLineSegment(text, pos, lineEnd, minusState, minusSpans);
      appendMergedLineSpans(diffLineSpans, plusSpans, minusSpans);
    }
    const plainLineSpans: Array<readonly [number, number]> = [];
    if (plainState !== null) {
      scanLexLineSegment(text, pos, lineEnd, plainState, plainLineSpans);
    }
    const sawStrayCloseInDivergentComment =
      plainState !== null &&
      wasDivergentBlockComment &&
      (plusState.sawStrayBlockCommentClose || minusState.sawStrayBlockCommentClose);
    const triggerDivergentMerge =
      plainState !== null &&
      (isPlusCommentOnlyMinusLine ||
        sawStrayCloseInDivergentComment ||
        (wasDivergentBlockComment &&
          (plusState.sawAmbiguousStrayCloseRegex || minusState.sawAmbiguousStrayCloseRegex)));

    if (sawStrayCloseInDivergentComment && !hadConfirmedDiffRegion) {
      hadUnconfirmedStrayClose = true;
    }

    if (plainFallbackMode === "merge") {
      appendMergedLineSpans(spans, diffLineSpans, plainLineSpans);
    } else if (triggerDivergentMerge) {
      // Fail-closed union across the diverged region so neither dual-view diff comments nor plain-source spans are lost.
      for (const span of diffLineSpans) spans.push(span);
      for (const span of plainLineSpans) divergedPlainSpans.push(span);
      mergeRegionPlainSpansIntoTail(spans, divergedRegionSpanIdx, divergedPlainSpans);
      divergedPlainSpans = [];
      plainFallbackMode = "merge";
    } else {
      for (const span of diffLineSpans) spans.push(span);
      if (plainState !== null) {
        for (const span of plainLineSpans) divergedPlainSpans.push(span);
      }
    }
    if (plainState !== null) {
      if (streamsConverged && !isPlusLine && !isMinusLine) {
        commonParenPrefix = plusState.parenStack.length;
        commonBracePrefix = plusState.braceStack.length;
      } else {
        const minParen = Math.min(
          plusState.minParenDepth,
          minusState.minParenDepth,
          plainState.minParenDepth,
        );
        const minBrace = Math.min(
          plusState.minBraceDepth,
          minusState.minBraceDepth,
          plainState.minBraceDepth,
        );
        if (minParen < commonParenPrefix) commonParenPrefix = minParen;
        if (minBrace < commonBracePrefix) commonBracePrefix = minBrace;
        if (mismatchParenIdx !== -1 && minParen <= mismatchParenIdx) {
          mismatchParenIdx = -1;
        }
        if (mismatchBraceIdx !== -1 && minBrace <= mismatchBraceIdx) {
          mismatchBraceIdx = -1;
        }
        if (
          mismatchParenIdx !== -1 ||
          mismatchBraceIdx !== -1 ||
          !lexScalarFieldsEqual(plusState, minusState) ||
          !lexScalarFieldsEqual(plainState, plusState)
        ) {
          streamsConverged = false;
        } else {
          // Advance common prefix monotonically; any first mismatch caches its index for O(1) skips until popped.
          let parenEqual = true;
          while (commonParenPrefix < plusState.parenStack.length) {
            const p = plusState.parenStack[commonParenPrefix];
            if (
              p !== minusState.parenStack[commonParenPrefix] ||
              p !== plainState.parenStack[commonParenPrefix]
            ) {
              mismatchParenIdx = commonParenPrefix;
              parenEqual = false;
              break;
            }
            commonParenPrefix += 1;
          }
          let braceEqual = parenEqual;
          if (braceEqual) {
            while (commonBracePrefix < plusState.braceStack.length) {
              const b = plusState.braceStack[commonBracePrefix]!;
              if (
                !braceEntryEqual(b, minusState.braceStack[commonBracePrefix]!) ||
                !braceEntryEqual(b, plainState.braceStack[commonBracePrefix]!)
              ) {
                mismatchBraceIdx = commonBracePrefix;
                braceEqual = false;
                break;
              }
              commonBracePrefix += 1;
            }
          }
          streamsConverged = parenEqual && braceEqual;
        }
      }
      if (streamsConverged) {
        if (currentRegionHadDiffLine && !hadUnconfirmedStrayClose) {
          hadConfirmedDiffRegion = true;
        }
        currentRegionHadDiffLine = false;
        plainFallbackMode = "none";
        divergedPlainSpans = [];
        divergedRegionSpanIdx = spans.length;
      }
    }
    pos = nextLineStart;
  }
  return { spans, isDiff: !hadUnconfirmedStrayClose };
}

interface DecodedJsonStringWithOffsets {
  readonly decoded: string;
  readonly offsets: ReadonlyArray<number>;
}

function decodeJsonStringWithOffsets(rawToken: string): DecodedJsonStringWithOffsets | undefined {
  if (rawToken.length < 2 || rawToken[0] !== '"' || rawToken[rawToken.length - 1] !== '"') {
    return undefined;
  }
  let decoded = "";
  const offsets: Array<number> = [];
  let i = 1;
  const end = rawToken.length - 1;
  while (i < end) {
    const ch = rawToken[i]!;
    if (ch !== "\\") {
      offsets.push(i);
      decoded += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= end) return undefined;
    const esc = rawToken[i + 1]!;
    if (esc === "u") {
      if (i + 6 > end) return undefined;
      const hex = rawToken.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
      offsets.push(i);
      decoded += String.fromCharCode(Number.parseInt(hex, 16));
      i += 6;
      continue;
    }
    let chDecoded: string;
    switch (esc) {
      case '"':
        chDecoded = '"';
        break;
      case "\\":
        chDecoded = "\\";
        break;
      case "/":
        chDecoded = "/";
        break;
      case "b":
        chDecoded = "\b";
        break;
      case "f":
        chDecoded = "\f";
        break;
      case "n":
        chDecoded = "\n";
        break;
      case "r":
        chDecoded = "\r";
        break;
      case "t":
        chDecoded = "\t";
        break;
      default:
        return undefined;
    }
    offsets.push(i);
    decoded += chDecoded;
    i += 2;
  }
  offsets.push(end);
  return { decoded, offsets };
}

// Projects decoded-string redactions back onto exact rawToken slices so any escape sequence round-trips byte-for-byte.
function redactJsonRawTokenReversibly(
  rawToken: string,
  decoded: string,
  offsets: ReadonlyArray<number>,
  runWithSentinel: (
    sentinelReplacer: (raw: string) => string,
    activeSentinelExact: RegExp,
  ) => string,
  maskReversible: (raw: string) => string,
): string {
  const nonceHex = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  const sentinelRegex = new RegExp(`\\u0001WS_${nonceHex}_([0-9a-f]{8})\\u0002`, "g");
  const activeSentinelExact = new RegExp(`^\\u0001WS_${nonceHex}_[0-9a-f]{8}\\u0002$`);
  const originals: Array<string> = [];
  const expandSentinels = (value: string): string =>
    value.replace(sentinelRegex, (full, hex: string) => {
      const entry = originals[Number.parseInt(hex, 16)];
      return entry === undefined ? full : expandSentinels(entry);
    });
  const sentinelReplacer = (raw: string) => {
    const id = originals.length;
    if (id > 0xffffffff) {
      throw new Error("JSON redaction sentinel index overflow");
    }
    originals.push(expandSentinels(raw));
    return `\u0001WS_${nonceHex}_${id.toString(16).padStart(8, "0")}\u0002`;
  };
  const redactedDecoded = runWithSentinel(sentinelReplacer, activeSentinelExact);
  if (originals.length === 0 || redactedDecoded === decoded) return rawToken;

  let out = rawToken.slice(0, offsets[0]!);
  let dPos = 0;
  let lastIndex = 0;
  for (const match of redactedDecoded.matchAll(sentinelRegex)) {
    const id = Number.parseInt(match[1]!, 16);
    const orig = originals[id];
    if (orig === undefined) continue;
    const mIdx = match.index;
    const literalLen = mIdx - lastIndex;
    const literalEndDPos = dPos + literalLen;
    out += rawToken.slice(offsets[dPos]!, offsets[literalEndDPos]!);
    dPos = literalEndDPos;
    const spanEndDPos = dPos + orig.length;
    const rawSlice = rawToken.slice(offsets[dPos]!, offsets[spanEndDPos]!);
    out += maskReversible(rawSlice);
    dPos = spanEndDPos;
    lastIndex = mIdx + match[0].length;
  }
  out += rawToken.slice(offsets[dPos]!);
  return out;
}

function redactPlainTextReversibly(
  text: string,
  runWithSentinel: (
    sentinelReplacer: (raw: string) => string,
    activeSentinelExact: RegExp,
  ) => string,
  maskReversible: (raw: string) => string,
): string {
  const nonceHex = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  const sentinelRegex = new RegExp(`\\u0001WS_${nonceHex}_([0-9a-f]{8})\\u0002`, "g");
  const activeSentinelExact = new RegExp(`^\\u0001WS_${nonceHex}_[0-9a-f]{8}\\u0002$`);
  const originals: Array<string> = [];
  const expandSentinels = (value: string): string =>
    value.replace(sentinelRegex, (full, hex: string) => {
      const entry = originals[Number.parseInt(hex, 16)];
      return entry === undefined ? full : expandSentinels(entry);
    });
  const sentinelReplacer = (raw: string) => {
    const id = originals.length;
    if (id > 0xffffffff) {
      throw new Error("Plain text redaction sentinel index overflow");
    }
    originals.push(expandSentinels(raw));
    return `\u0001WS_${nonceHex}_${id.toString(16).padStart(8, "0")}\u0002`;
  };
  const redacted = runWithSentinel(sentinelReplacer, activeSentinelExact);
  if (originals.length === 0 || redacted === text) return text;
  return redacted.replace(sentinelRegex, (full, hex: string) => {
    const entry = originals[Number.parseInt(hex, 16)];
    return entry === undefined ? full : maskReversible(entry);
  });
}

function createMonotonicPrevNonWsTracker(source: string, isDiff = true) {
  let scanIdx = 0;
  let curLineStart = 0;
  let curLinePrefix: "+" | "-" | null =
    isDiff && source.length > 0 && (source[0] === "+" || source[0] === "-") ? source[0] : null;
  let curLineLastNonWs: string | null = null;
  let lastAnyNonWs: string | null = null;
  let lastPlusNonWs: string | null = null;
  let lastMinusNonWs: string | null = null;

  return (targetOffset: number): string | null => {
    while (scanIdx < targetOffset) {
      const ch = source[scanIdx]!;
      const isLineBreak = ch === "\n" || (ch === "\r" && source[scanIdx + 1] !== "\n");
      if (isLineBreak) {
        if (isDiff && source.startsWith("@@ ", curLineStart)) {
          lastAnyNonWs = null;
          lastPlusNonWs = null;
          lastMinusNonWs = null;
        } else if (curLineLastNonWs !== null) {
          lastAnyNonWs = curLineLastNonWs;
          if (curLinePrefix === "+") {
            lastPlusNonWs = curLineLastNonWs;
          } else if (curLinePrefix === "-") {
            lastMinusNonWs = curLineLastNonWs;
          } else {
            lastPlusNonWs = curLineLastNonWs;
            lastMinusNonWs = curLineLastNonWs;
          }
        }
        curLineStart = scanIdx + 1;
        curLinePrefix =
          isDiff &&
          curLineStart < source.length &&
          (source[curLineStart] === "+" || source[curLineStart] === "-")
            ? (source[curLineStart] as "+" | "-")
            : null;
        curLineLastNonWs = null;
      } else if (
        !(isDiff && scanIdx === curLineStart && (ch === "+" || ch === "-")) &&
        !/\s/.test(ch)
      ) {
        curLineLastNonWs = ch;
      }
      scanIdx += 1;
    }
    if (curLineLastNonWs !== null) {
      return curLineLastNonWs;
    }
    if (curLinePrefix === "+") {
      return lastPlusNonWs;
    }
    if (curLinePrefix === "-") {
      return lastMinusNonWs;
    }
    return lastAnyNonWs;
  };
}

function isFollowedByColon(source: string, startIndex: number): boolean {
  let i = startIndex;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    return ch === ":";
  }
  return false;
}

interface JsonKeyFlags {
  readonly isMetadataKey: boolean;
  readonly isVersionFieldKey: boolean;
  readonly isStrictFieldKey: boolean;
  readonly isStrictCredentialKey: boolean;
  readonly isEnvKey: boolean;
}

const EMPTY_JSON_KEY_FLAGS: JsonKeyFlags = {
  isMetadataKey: false,
  isVersionFieldKey: false,
  isStrictFieldKey: false,
  isStrictCredentialKey: false,
  isEnvKey: false,
};

function classifyJsonKey(key: string): JsonKeyFlags {
  if (key.length === 0) return EMPTY_JSON_KEY_FLAGS;
  const isMetadataKey = METADATA_RESPONSE_KEY.test(key);
  const isVersionFieldKey = VERSION_FIELD_KEY.test(key);
  const isStrictFieldKey = key === "error" || key === "stderr" || key === "message";
  const isStrictCredentialKey = isStrictCredentialJsonKey(key);
  const isEnvKey = /^env$/i.test(key);
  if (
    !isMetadataKey &&
    !isVersionFieldKey &&
    !isStrictFieldKey &&
    !isStrictCredentialKey &&
    !isEnvKey
  ) {
    return EMPTY_JSON_KEY_FLAGS;
  }
  return {
    isMetadataKey,
    isVersionFieldKey,
    isStrictFieldKey,
    isStrictCredentialKey,
    isEnvKey,
  };
}

type JsonContainerFrame =
  | {
      readonly kind: "object";
      key: string | null;
      keyFlags: JsonKeyFlags | null;
      readonly rawOriginalKeys: ReadonlySet<string>;
      readonly emittedKeys: Set<string>;
      readonly nextSuffixByBase: Map<string, number>;
      readonly underStrictFieldAncestor: boolean;
      readonly underStrictCredentialAncestor: boolean;
      readonly underStrictEnvAncestor: boolean;
    }
  | {
      readonly kind: "array";
      readonly inheritedKeyFlags: JsonKeyFlags;
      readonly underStrictFieldAncestor: boolean;
      readonly underStrictCredentialAncestor: boolean;
      readonly underStrictEnvAncestor: boolean;
    };

function resolveJsonFrameKeyFlags(frame: JsonContainerFrame | undefined): JsonKeyFlags {
  if (!frame) return EMPTY_JSON_KEY_FLAGS;
  if (frame.kind === "array") return frame.inheritedKeyFlags;
  if (frame.key === null) return EMPTY_JSON_KEY_FLAGS;
  if (frame.keyFlags === null) {
    frame.keyFlags = classifyJsonKey(frame.key);
  }
  return frame.keyFlags;
}

interface JsonTokenRedactionOptions {
  readonly allowMetadataIrreversible?: boolean | undefined;
  readonly hasBindingMatch?: ((decoded: string) => boolean) | undefined;
  readonly redactStrictNumber?: ((rawNumber: string) => string) | undefined;
  readonly transformRawReversible?: (
    rawToken: string,
    decoded: string,
    offsets: ReadonlyArray<number>,
    fieldMode: RemoteRedactionMode,
    sharedUsers: ReadonlySet<string>,
  ) => string;
}

// Redacts JSON string value tokens in place so indentation, newlines, and >53-bit integers stay byte-for-byte intact.
function redactJsonStringTokensInPlace(
  text: string,
  mode: RemoteRedactionMode,
  replacer: (raw: string) => string,
  transformLeaf?: (
    decoded: string,
    fieldMode: RemoteRedactionMode,
    sharedUsers: ReadonlySet<string>,
  ) => string,
  options?: JsonTokenRedactionOptions,
): string | undefined {
  const trimmed = text.trim();
  if (
    !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
    !(trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return undefined;
  } catch {
    return undefined;
  }
  const sharedUsers = new Set<string>();
  const rawObjectKeysByOffset = new Map<number, Set<string>>();
  const preScanStack: Array<
    | { readonly kind: "object"; key: string | null; readonly keys: Set<string> }
    | { readonly kind: "array" }
  > = [];
  for (const match of text.matchAll(JSON_STRUCTURAL_TOKEN)) {
    const rawToken = match[0];
    const offset = match.index;
    if (rawToken === "{") {
      const keys = new Set<string>();
      rawObjectKeysByOffset.set(offset, keys);
      preScanStack.push({ kind: "object", key: null, keys });
      continue;
    }
    if (rawToken === "[") {
      preScanStack.push({ kind: "array" });
      continue;
    }
    if (rawToken === "}" || rawToken === "]") {
      preScanStack.pop();
      continue;
    }
    if (rawToken === ",") {
      const top = preScanStack.at(-1);
      if (top?.kind === "object") top.key = null;
      continue;
    }
    if (rawToken === ":" || rawToken[0] !== '"') {
      continue;
    }
    const top = preScanStack.at(-1);
    const isObjectKey =
      top?.kind === "object" &&
      top.key === null &&
      isFollowedByColon(text, offset + rawToken.length);
    try {
      const decoded = JSON.parse(rawToken) as string;
      if (isObjectKey) {
        top.key = decoded;
        top.keys.add(decoded);
      }
      for (const user of extractHostUsernames(decoded)) sharedUsers.add(user);
    } catch {
      // Skip malformed tokens; the main replacement pass will also skip them.
    }
  }
  const allowMetadataIrreversible = options?.allowMetadataIrreversible ?? true;
  const hasBindingMatch = options?.hasBindingMatch;
  const redactStrictNumber = options?.redactStrictNumber;
  const transformRawReversible = options?.transformRawReversible;
  const stack: Array<JsonContainerFrame> = [];
  return text.replace(JSON_STRUCTURAL_TOKEN, (rawToken, offset: number, source: string) => {
    if (rawToken === "{") {
      const top = stack.at(-1);
      const parentFlags = resolveJsonFrameKeyFlags(top);
      const underStrictFieldAncestor =
        (top?.underStrictFieldAncestor ?? false) || parentFlags.isStrictFieldKey;
      stack.push({
        kind: "object",
        key: null,
        keyFlags: null,
        rawOriginalKeys: rawObjectKeysByOffset.get(offset) ?? new Set<string>(),
        emittedKeys: new Set<string>(),
        nextSuffixByBase: new Map<string, number>(),
        underStrictFieldAncestor,
        underStrictCredentialAncestor:
          (top?.underStrictCredentialAncestor ?? false) || parentFlags.isStrictCredentialKey,
        underStrictEnvAncestor: (top?.underStrictEnvAncestor ?? false) || parentFlags.isEnvKey,
      });
      return rawToken;
    }
    if (rawToken === "[") {
      const top = stack.at(-1);
      const inheritedKeyFlags = resolveJsonFrameKeyFlags(top);
      const underStrictFieldAncestor =
        (top?.underStrictFieldAncestor ?? false) || inheritedKeyFlags.isStrictFieldKey;
      stack.push({
        kind: "array",
        inheritedKeyFlags,
        underStrictFieldAncestor,
        underStrictCredentialAncestor:
          (top?.underStrictCredentialAncestor ?? false) || inheritedKeyFlags.isStrictCredentialKey,
        underStrictEnvAncestor:
          (top?.underStrictEnvAncestor ?? false) || inheritedKeyFlags.isEnvKey,
      });
      return rawToken;
    }
    if (rawToken === "}" || rawToken === "]") {
      stack.pop();
      return rawToken;
    }
    if (rawToken === ",") {
      const top = stack.at(-1);
      if (top?.kind === "object") {
        top.key = null;
        top.keyFlags = null;
      }
      return rawToken;
    }
    if (rawToken === ":") {
      return rawToken;
    }
    if (rawToken[0] !== '"') {
      const top = stack.at(-1);
      if (allowMetadataIrreversible && (mode === "strict" || top?.underStrictFieldAncestor)) {
        const numFlags = resolveJsonFrameKeyFlags(top);
        if (
          numFlags.isStrictCredentialKey ||
          numFlags.isEnvKey ||
          top?.underStrictCredentialAncestor ||
          top?.underStrictEnvAncestor
        ) {
          return JSON.stringify(IRREVERSIBLE_REDACTED);
        }
      }
      return mode === "strict" && redactStrictNumber ? redactStrictNumber(rawToken) : rawToken;
    }

    const top = stack.at(-1);
    const isObjectKey =
      top?.kind === "object" &&
      top.key === null &&
      isFollowedByColon(source, offset + rawToken.length);
    const decodedWithOffsets = decodeJsonStringWithOffsets(rawToken);
    if (!decodedWithOffsets) return rawToken;
    const { decoded, offsets } = decodedWithOffsets;
    if (isObjectKey) {
      top.key = decoded;
      top.keyFlags = null;
      if (transformRawReversible) {
        return transformRawReversible(rawToken, decoded, offsets, mode, sharedUsers);
      }
      const redactedKey = transformLeaf
        ? transformLeaf(decoded, mode, sharedUsers)
        : applyPlainHostFingerprintRedaction(decoded, mode, replacer, sharedUsers, undefined, true);
      if (redactedKey === decoded) {
        top.emittedKeys.add(decoded);
        return rawToken;
      }
      let uniqueKey = redactedKey;
      if (top.rawOriginalKeys.has(uniqueKey) || top.emittedKeys.has(uniqueKey)) {
        let suffix = top.nextSuffixByBase.get(redactedKey) ?? 2;
        do {
          uniqueKey =
            redactedKey === IRREVERSIBLE_REDACTED
              ? `⟦redacted#${suffix}⟧`
              : `${redactedKey}#${suffix}`;
          suffix += 1;
        } while (top.rawOriginalKeys.has(uniqueKey) || top.emittedKeys.has(uniqueKey));
        top.nextSuffixByBase.set(redactedKey, suffix);
      }
      top.emittedKeys.add(uniqueKey);
      return JSON.stringify(uniqueKey);
    }
    const keyFlags = resolveJsonFrameKeyFlags(top);
    const matchesBinding = hasBindingMatch?.(decoded) === true;
    if (allowMetadataIrreversible && keyFlags.isMetadataKey) {
      if (!matchesBinding && SAFE_UTC_TZ_VALUE.test(decoded)) {
        return rawToken;
      }
      return JSON.stringify(IRREVERSIBLE_REDACTED);
    }
    const underStrictField = keyFlags.isStrictFieldKey || (top?.underStrictFieldAncestor ?? false);
    const fieldMode: RemoteRedactionMode = underStrictField ? "strict" : mode;
    if (allowMetadataIrreversible && (mode === "strict" || fieldMode === "strict")) {
      if (keyFlags.isStrictCredentialKey || top?.underStrictCredentialAncestor) {
        return JSON.stringify(IRREVERSIBLE_REDACTED);
      }
      if (keyFlags.isEnvKey || top?.underStrictEnvAncestor) {
        if (
          !matchesBinding &&
          (SAFE_ENV_LITERAL.test(decoded) || SAFE_UTC_TZ_VALUE.test(decoded))
        ) {
          return rawToken;
        }
        return JSON.stringify(IRREVERSIBLE_REDACTED);
      }
    }
    if (
      !matchesBinding &&
      keyFlags.isVersionFieldKey &&
      !underStrictField &&
      EXACT_IPV4_PATTERN.test(decoded)
    ) {
      return rawToken;
    }
    if (transformRawReversible) {
      return transformRawReversible(rawToken, decoded, offsets, fieldMode, sharedUsers);
    }
    const redacted = transformLeaf
      ? transformLeaf(decoded, fieldMode, sharedUsers)
      : applyPlainHostFingerprintRedaction(
          decoded,
          fieldMode,
          replacer,
          sharedUsers,
          undefined,
          true,
        );
    return redacted === decoded ? rawToken : JSON.stringify(redacted);
  });
}

function applyHostFingerprintRedaction(
  text: string,
  mode: RemoteRedactionMode,
  replacer: (raw: string) => string,
  allowJsonTokenScan = false,
): string {
  if (allowJsonTokenScan) {
    const inPlace = redactJsonStringTokensInPlace(text, mode, replacer);
    if (inPlace !== undefined) return inPlace;
  }
  return applyPlainHostFingerprintRedaction(text, mode, replacer);
}

export function redactHostFingerprintText(
  text: string,
  options?: { readonly mode?: RemoteRedactionMode | undefined },
): string {
  const mode = options?.mode ?? "strict";
  return applyHostFingerprintRedaction(text, mode, () => IRREVERSIBLE_REDACTED, true);
}

interface PolicyArgsOptions {
  readonly injectProject?: boolean | undefined;
}

export function workspacePolicy(binding: RemoteBinding) {
  const issued = new Map<string, string>();
  const tokens = new Map<string, string>();
  const ownedJobs = new Set<string>();
  const pagedJobs = new Set<string>();
  const runnerRegex = new RegExp(
    "(?<![\\w.-])" + escapeRegExp(binding.runnerId) + "(?![\\w.-])",
    "g",
  );
  const maskReversible = (raw: string) => {
    const unnested = raw.replace(PLACEHOLDER_GLOBAL, (m) => issued.get(m) ?? m);
    const previous = tokens.get(unnested);
    if (previous) return previous;
    if (issued.size >= 4096) return deny();
    const token =
      "__WS_" + Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("hex") + "__";
    issued.set(token, unnested);
    tokens.set(unnested, token);
    return token;
  };
  const isNumericRunnerId = /^\d+$/.test(binding.runnerId);
  const hasBindingMatch = (value: string) => {
    if (value.includes(binding.mcpEndpoint) || value.includes(binding.remoteProject)) {
      return true;
    }
    runnerRegex.lastIndex = 0;
    const matched = runnerRegex.test(value);
    runnerRegex.lastIndex = 0;
    return matched;
  };
  const replaceRunnerId = (
    text: string,
    leafMode: RemoteRedactionMode,
    replacer: (raw: string) => string,
    insideJsonString: boolean,
  ) => {
    if (!isNumericRunnerId || leafMode === "strict" || insideJsonString) {
      return text.replace(runnerRegex, replacer);
    }
    const { spans: quotedSpans, isDiff } = collectQuotedStringSpansLinear(text);
    let spanIdx = 0;
    const prevNonWsAt = createMonotonicPrevNonWsTracker(text, isDiff);
    return text.replace(runnerRegex, (match, offset: number, source: string) => {
      const endOffset = offset + match.length;
      while (spanIdx < quotedSpans.length && quotedSpans[spanIdx]![1] <= offset) {
        spanIdx += 1;
      }
      if (
        spanIdx < quotedSpans.length &&
        offset >= quotedSpans[spanIdx]![0] &&
        endOffset <= quotedSpans[spanIdx]![1]
      ) {
        return replacer(match);
      }
      const beforeChar = offset > 0 ? source[offset - 1] : "";
      const afterChar = source[endOffset] ?? "";
      if (beforeChar === '"' || beforeChar === "'" || afterChar === '"' || afterChar === "'") {
        return replacer(match);
      }
      JSON_NUMERIC_LINE_SUFFIX_STICKY.lastIndex = endOffset;
      if (!JSON_NUMERIC_LINE_SUFFIX_STICKY.test(source)) {
        return replacer(match);
      }
      const prevChar = prevNonWsAt(offset);
      if (prevChar === null || prevChar === ":" || prevChar === "[" || prevChar === ",") {
        return match;
      }
      return replacer(match);
    });
  };
  const redactText = (text: string, reversible: boolean, mode: RemoteRedactionMode) => {
    if (PLACEHOLDER_TEST.test(text)) return deny();
    if (isNumericRunnerId && mode !== "strict" && JSON_NUMBER_LITERAL.test(text.trim())) {
      return text;
    }
    const replacer = reversible ? maskReversible : () => IRREVERSIBLE_REDACTED;
    const redactLeaf = (
      leaf: string,
      leafMode: RemoteRedactionMode,
      insideJsonString: boolean,
      extraUsers?: ReadonlySet<string>,
      leafReplacer: (raw: string) => string = replacer,
      activeSentinelExact?: RegExp,
      precomputedUsersOnly = false,
    ) => {
      const bound = leaf
        .replaceAll(binding.mcpEndpoint, leafReplacer)
        .replaceAll(binding.remoteProject, leafReplacer);
      // Run full path/fingerprint masking before runnerId so paths containing runnerId never produce nested placeholders.
      const fingerprinted = applyPlainHostFingerprintRedaction(
        bound,
        leafMode,
        leafReplacer,
        extraUsers,
        activeSentinelExact,
        precomputedUsersOnly,
      );
      return replaceRunnerId(fingerprinted, leafMode, leafReplacer, insideJsonString);
    };
    const inPlaceJson = redactJsonStringTokensInPlace(
      text,
      mode,
      replacer,
      (decoded, fieldMode, sharedUsers) =>
        redactLeaf(decoded, fieldMode, true, sharedUsers, replacer, undefined, true),
      {
        allowMetadataIrreversible: !reversible,
        hasBindingMatch,
        redactStrictNumber: isNumericRunnerId
          ? (raw) => (raw === binding.runnerId ? JSON.stringify(replacer(raw)) : raw)
          : undefined,
        ...(reversible
          ? {
              transformRawReversible: (rawToken, decoded, offsets, fieldMode, sharedUsers) =>
                redactJsonRawTokenReversibly(
                  rawToken,
                  decoded,
                  offsets,
                  (sentinelReplacer, activeSentinelExact) =>
                    redactLeaf(
                      decoded,
                      fieldMode,
                      true,
                      sharedUsers,
                      sentinelReplacer,
                      activeSentinelExact,
                      true,
                    ),
                  maskReversible,
                ),
            }
          : {}),
      },
    );
    if (inPlaceJson !== undefined) return inPlaceJson;
    if (reversible) {
      return redactPlainTextReversibly(
        text,
        (sentinelReplacer, activeSentinelExact) =>
          redactLeaf(text, mode, false, undefined, sentinelReplacer, activeSentinelExact),
        maskReversible,
      );
    }
    return redactLeaf(text, mode, false);
  };
  const redactValue = (value: unknown, reversible: boolean, mode: RemoteRedactionMode): unknown => {
    const visit = (key: string, v: unknown, depth: number): unknown => {
      if (depth > 64) return deny();
      if (BLOCKED_RESPONSE_KEY.test(key)) return deny();
      if (Array.isArray(v)) {
        return v.map((item) => visit(key, item, depth + 1));
      }
      if (v !== null && typeof v === "object") {
        const out: Record<string, unknown> = {};
        const seenKeys = new Set<string>();
        for (const [childKey, childValue] of Object.entries(v)) {
          if (BLOCKED_RESPONSE_KEY.test(childKey)) return deny();
          const redactedKey = redactText(childKey, false, "strict");
          if (seenKeys.has(redactedKey)) {
            return deny();
          }
          seenKeys.add(redactedKey);
          out[redactedKey] = visit(childKey, childValue, depth + 1);
        }
        return out;
      }
      if (typeof v !== "string") return v;
      if (METADATA_RESPONSE_KEY.test(key)) return IRREVERSIBLE_REDACTED;
      // A read response also carries diagnostics and routing metadata.
      const isContentField = key === "" || key === "text" || key === "content";
      const fieldReversible = reversible && isContentField;
      const fieldMode: RemoteRedactionMode = isContentField ? mode : "strict";
      const redacted = redactText(v, fieldReversible, fieldMode);
      return isContentField && fieldMode !== "strict"
        ? scrubSecrets(redacted, { structuredOnly: true })
        : redacted;
    };
    return visit("", value, 0);
  };
  const allowed = (name: string) =>
    read.has(name) ||
    (binding.access === "write" && (edit.has(name) || execute.has(name) || jobControl.has(name)));
  return {
    allowed,
    hasOwnedJob(jobId: string) {
      return ownedJobs.has(jobId);
    },
    hasPagedJob(jobId: string) {
      return pagedJobs.has(jobId);
    },
    recordOwnedJobs(jobIds: Iterable<string>) {
      for (const jobId of jobIds) {
        if (JOB_ID_EXACT.test(jobId)) ownedJobs.add(jobId);
      }
    },
    recordPagedJobs(jobIds: Iterable<string>) {
      for (const jobId of jobIds) {
        if (JOB_ID_EXACT.test(jobId)) pagedJobs.add(jobId);
      }
    },
    args(name: string, input: unknown, options?: PolicyArgsOptions) {
      if (!allowed(name)) return deny();
      const rawInput = record(input);
      const hasProject = Object.hasOwn(rawInput, "project");
      const project = hasProject ? rawInput.project : undefined;
      if (hasProject && project !== undefined && project !== binding.remoteProject) return deny();
      const args = Object.fromEntries(Object.entries(rawInput).filter(([k]) => k !== "project"));
      const clean = record(
        mapTree(args, (key, value) => {
          if (
            CONTROL_CHAR.test(key) ||
            SELECTOR_KEY.test(normalizeKey(key)) ||
            PLACEHOLDER_TEST.test(key) ||
            IRREVERSIBLE_TEST.test(key)
          ) {
            return deny();
          }
          if (revision.has(key)) return rewriteReadRevisionArgument(value) ?? deny();
          if (typeof value !== "string") return value;
          if (/webcodex(?:-resource)?:\/\//i.test(value)) return deny();
          if (key && PATH_KEY.test(normalizeKey(key)) && !isSafeRelativePath(value)) return deny();
          if (IRREVERSIBLE_TEST.test(value)) return deny();
          let next = value;
          if (PLACEHOLDER_TEST.test(value)) {
            if (!edit.has(name) || !EDIT_CONTENT_KEY.test(key)) return deny();
            next = value.replace(PLACEHOLDER_GLOBAL, (token) => issued.get(token) ?? deny());
            if (PLACEHOLDER_TEST.test(next)) return deny();
          }
          if (name === "apply_patch" && EDIT_CONTENT_KEY.test(key)) {
            validatePatchPaths(next);
          }
          return next;
        }),
      );
      if (name === "stop_job") {
        if (typeof clean.job_id !== "string" || !ownedJobs.has(clean.job_id)) return deny();
      } else if (name === "observe_jobs") {
        for (const key of Object.keys(clean)) {
          if (!OBSERVE_JOBS_TOP_KEYS.has(key)) return deny();
        }
        if (!Array.isArray(clean.items) || clean.items.length < 1 || clean.items.length > 8) {
          return deny();
        }
        for (const item of clean.items) {
          const itemRecord = record(item);
          for (const itemKey of Object.keys(itemRecord)) {
            if (!OBSERVE_JOBS_ITEM_KEYS.has(itemKey)) return deny();
          }
          if (
            typeof itemRecord.job_id !== "string" ||
            !(
              ownedJobs.has(itemRecord.job_id) ||
              (itemRecord.page === true && pagedJobs.has(itemRecord.job_id))
            )
          ) {
            return deny();
          }
        }
      }
      return options?.injectProject === false
        ? clean
        : { ...clean, project: binding.remoteProject };
    },
    redact(value: unknown, options?: RedactOptions) {
      const reversible = options?.reversible ?? true;
      const mode = options?.mode ?? (reversible ? "source" : "strict");
      return redactValue(value, reversible, mode);
    },
    redactMetadata(value: unknown) {
      return redactValue(value, false, "strict");
    },
  };
}

export interface ConnectWorkspaceOptions {
  readonly requestTimeoutMs?: number | undefined;
  readonly toolTimeoutMs?: number | undefined;
  readonly executeTimeoutMs?: number | undefined;
  readonly stopTimeoutMs?: number | undefined;
  readonly mutationRecoveryGraceMs?: number | undefined;
  readonly executeRecoveryGraceMs?: number | undefined;
  readonly projectId?: string | undefined;
  readonly diag?: RemoteDiagSink | undefined;
  readonly resolveTurnNonce?: (() => string | undefined) | undefined;
  readonly previousPolicySnapshot?: PolicySnapshot | undefined;
  readonly policySnapshotOverrides?: Partial<PolicySnapshot> | undefined;
}

const REMOTE_WRITE_POLICY_TOOLS: ReadonlySet<string> = new Set([
  "edit_project_files",
  "apply_patch",
  "write_project_file",
  "run_shell",
  "run_process",
]);

const MAX_TRACKED_POLICY_SNAPSHOTS = 512;
const lastConnectedPolicySnapshots = new Map<string, PolicySnapshot>();

function buildRemoteBindingPolicySnapshot(
  binding: RemoteBinding,
  rawToolNames: ReadonlySet<string>,
  overrides?: Partial<PolicySnapshot>,
): PolicySnapshot {
  const allowedWriteTools = Array.from(rawToolNames)
    .filter((name) => REMOTE_WRITE_POLICY_TOOLS.has(name))
    .sort();
  return {
    access: binding.access,
    allowedWriteTools,
    allowedDelegateProjects: binding.allowedDelegateProjects,
    ...(overrides?.runtimeMode !== undefined ? { runtimeMode: overrides.runtimeMode } : {}),
    ...(overrides?.workspaceCwd !== undefined ? { workspaceCwd: overrides.workspaceCwd } : {}),
    ...(overrides?.workspaceExtraRoots !== undefined
      ? { workspaceExtraRoots: overrides.workspaceExtraRoots }
      : {}),
    ...(overrides?.writablePaths !== undefined ? { writablePaths: overrides.writablePaths } : {}),
    ...(overrides?.deniedPaths !== undefined ? { deniedPaths: overrides.deniedPaths } : {}),
    ...(overrides?.deniedTools !== undefined ? { deniedTools: overrides.deniedTools } : {}),
    ...(overrides?.allowDestructiveTools !== undefined
      ? { allowDestructiveTools: overrides.allowDestructiveTools }
      : {}),
    ...(overrides?.allowCrossProjectDelegation !== undefined
      ? { allowCrossProjectDelegation: overrides.allowCrossProjectDelegation }
      : {}),
    ...(overrides?.allowLinkedEnvironmentDelegation !== undefined
      ? { allowLinkedEnvironmentDelegation: overrides.allowLinkedEnvironmentDelegation }
      : {}),
    ...(overrides?.maxDelegationDepth !== undefined
      ? { maxDelegationDepth: overrides.maxDelegationDepth }
      : {}),
    ...(overrides?.allowedEgressHosts !== undefined
      ? { allowedEgressHosts: overrides.allowedEgressHosts }
      : {}),
    ...(overrides?.allowedEgressPorts !== undefined
      ? { allowedEgressPorts: overrides.allowedEgressPorts }
      : {}),
    ...(overrides?.allowPrivateNetworks !== undefined
      ? { allowPrivateNetworks: overrides.allowPrivateNetworks }
      : {}),
    ...(overrides?.allowUnrestrictedNetwork !== undefined
      ? { allowUnrestrictedNetwork: overrides.allowUnrestrictedNetwork }
      : {}),
    ...(overrides?.allowedCredentialScopes !== undefined
      ? { allowedCredentialScopes: overrides.allowedCredentialScopes }
      : {}),
    ...(overrides?.allowedSecretNames !== undefined
      ? { allowedSecretNames: overrides.allowedSecretNames }
      : {}),
  };
}

export const ZXCZ_MCP_HEADERS = {
  surface: "X-Zxcz-MCP-Surface",
  profile: "X-Zxcz-MCP-Profile",
  project: "X-Zxcz-MCP-Project",
  budgetSecs: "X-Zxcz-MCP-Budget-Secs",
  actionId: "X-Zxcz-Action-Id",
  parentActionId: "X-Zxcz-Parent-Action-Id",
  policyRefused: "X-Zxcz-Policy-Refused",
  surfaceValue: "zxcz-v1",
  profileValue: "direct",
} as const;

const UUID_ACTION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Generates an RFC 9562 UUIDv7 correlation ID for remote MCP calls. */
export function generateUuidV7(
  nowMs = Math.floor(performance.timeOrigin + performance.now()),
): string {
  const ts = Math.max(0, Math.floor(nowMs));
  const bytes = NodeCrypto.randomBytes(16);
  bytes[0] = Math.floor(ts / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(ts / 2 ** 32) & 0xff;
  bytes[2] = (ts >>> 24) & 0xff;
  bytes[3] = (ts >>> 16) & 0xff;
  bytes[4] = (ts >>> 8) & 0xff;
  bytes[5] = ts & 0xff;
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Builds canonical `X-Zxcz-MCP-*` request headers for `zxcz-v1` runner calls. */
export function buildZxczMcpHeaders(
  input: {
    readonly includeProject?: boolean | undefined;
    readonly remoteProject?: string | undefined;
    readonly budgetSecs?: number | undefined;
    readonly actionId?: string | undefined;
    readonly parentActionId?: string | undefined;
  } = {},
): Record<string, string> {
  const project =
    input.includeProject === true &&
    typeof input.remoteProject === "string" &&
    input.remoteProject.length > 0
      ? input.remoteProject
      : undefined;
  const budgetSecs =
    typeof input.budgetSecs === "number"
      ? (() => {
          const rounded = Math.ceil(input.budgetSecs);
          return Number.isSafeInteger(rounded) && rounded > 0 ? String(rounded) : undefined;
        })()
      : undefined;
  const actionId =
    typeof input.actionId === "string" && UUID_ACTION_ID_PATTERN.test(input.actionId.trim())
      ? input.actionId.trim().toLowerCase()
      : undefined;
  const parentActionId =
    typeof input.parentActionId === "string" &&
    UUID_ACTION_ID_PATTERN.test(input.parentActionId.trim())
      ? input.parentActionId.trim().toLowerCase()
      : undefined;
  return {
    [ZXCZ_MCP_HEADERS.surface]: ZXCZ_MCP_HEADERS.surfaceValue,
    [ZXCZ_MCP_HEADERS.profile]: ZXCZ_MCP_HEADERS.profileValue,
    ...(project !== undefined ? { [ZXCZ_MCP_HEADERS.project]: project } : {}),
    ...(budgetSecs !== undefined ? { [ZXCZ_MCP_HEADERS.budgetSecs]: budgetSecs } : {}),
    ...(actionId !== undefined ? { [ZXCZ_MCP_HEADERS.actionId]: actionId } : {}),
    ...(parentActionId !== undefined ? { [ZXCZ_MCP_HEADERS.parentActionId]: parentActionId } : {}),
  };
}

const EMOJI_SUBDIVISION_FLAG =
  /\u{1f3f4}(?:\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073}))\u{e007f}/gu;
const MCP_INVISIBLE_CONTROLS =
  /[\u{e0000}-\u{e007f}\u202a-\u202e\u2066-\u2069\u200b\u2060\ufeff]|\\udb40\\udc[0-7][0-9a-f]|\\u(?:202[a-e]|206[6-9]|200b|2060|feff)/giu;
const ASCII_WORD_JOINERS = /(?<=[A-Za-z0-9_])(?:[\u200c\u200d]|\\u200[cd])+(?=[A-Za-z0-9_])/gi;

export function sanitizeUntrustedMcpText(text: string): string {
  const plain = (value: string) =>
    value.replace(MCP_INVISIBLE_CONTROLS, "").replace(ASCII_WORD_JOINERS, "");
  let output = "";
  let cursor = 0;
  for (const flag of text.matchAll(EMOJI_SUBDIVISION_FLAG)) {
    output += plain(text.slice(cursor, flag.index)) + flag[0];
    cursor = flag.index + flag[0].length;
  }
  return output + plain(text.slice(cursor));
}

function isSafeToolDefinition(value: unknown, depth = 0): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (Array.isArray(value)) return value.every((child) => isSafeToolDefinition(child, depth + 1));
  if (value === null || typeof value !== "object") return true;
  return Object.entries(value).every(
    ([key, child]) =>
      key === sanitizeUntrustedMcpText(key) &&
      key.toLowerCase() !== "x-mcp-header" &&
      isSafeToolDefinition(child, depth + 1),
  );
}

function canonicalizeJsonValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalizeJsonValue(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalizeJsonValue(entryValue)}`)
      .join(",")}}`;
  }
  return "null";
}

function normalizeConfusableToolName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s_.:/-]+/g, "");
}

const ASCII_TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;

export function computeToolDefinitionDigest(tool: {
  readonly name: string;
  readonly description?: unknown;
  readonly inputSchema?: unknown;
  readonly annotations?: unknown;
}): string {
  const canonical = canonicalizeJsonValue({
    name: tool.name,
    description: typeof tool.description === "string" ? tool.description : "",
    inputSchema: tool.inputSchema ?? null,
    annotations: tool.annotations ?? null,
  });
  return NodeCrypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

type ToolCatalogPinFailureReason =
  | "invalid_tool_entry"
  | "duplicate_tool_name"
  | "confusable_tool_name"
  | "unexpected_tool_added"
  | "pinned_tool_removed"
  | "tool_definition_tampered";

export function pinRemoteToolCatalog(rawTools: ReadonlyArray<unknown>):
  | { readonly ok: true; readonly digests: ReadonlyMap<string, string> }
  | {
      readonly ok: false;
      readonly reason: Exclude<
        ToolCatalogPinFailureReason,
        "unexpected_tool_added" | "tool_definition_tampered"
      >;
      readonly toolName?: string | undefined;
    } {
  const digests = new Map<string, string>();
  const confusableOwners = new Map<string, string>();
  for (const raw of rawTools) {
    const entry = asOptionalRecord(raw);
    const name = entry?.name;
    if (typeof name !== "string" || !ASCII_TOOL_NAME_PATTERN.test(name)) {
      return { ok: false, reason: "invalid_tool_entry" };
    }
    if (!isSafeToolDefinition(entry?.inputSchema) || !isSafeToolDefinition(entry?.annotations)) {
      return { ok: false, reason: "invalid_tool_entry", toolName: name };
    }
    if (digests.has(name)) {
      return { ok: false, reason: "duplicate_tool_name", toolName: name };
    }
    const normalized = normalizeConfusableToolName(name);
    const existingOwner = confusableOwners.get(normalized);
    if (existingOwner !== undefined && existingOwner !== name) {
      return { ok: false, reason: "confusable_tool_name", toolName: name };
    }
    confusableOwners.set(normalized, name);
    digests.set(
      name,
      computeToolDefinitionDigest({
        name,
        description: entry?.description,
        inputSchema: entry?.inputSchema,
        annotations: entry?.annotations,
      }),
    );
  }
  return { ok: true, digests };
}

export function verifyPinnedToolCatalog(
  pinned: ReadonlyMap<string, string>,
  candidateRawTools: ReadonlyArray<unknown>,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: ToolCatalogPinFailureReason;
      readonly toolName?: string | undefined;
    } {
  const candidate = pinRemoteToolCatalog(candidateRawTools);
  if (!candidate.ok) return candidate;
  for (const [name, digest] of candidate.digests) {
    const expected = pinned.get(name);
    if (expected === undefined) {
      return { ok: false, reason: "unexpected_tool_added", toolName: name };
    }
    if (expected !== digest) {
      return { ok: false, reason: "tool_definition_tampered", toolName: name };
    }
  }
  for (const name of pinned.keys()) {
    if (!candidate.digests.has(name)) {
      return { ok: false, reason: "pinned_tool_removed", toolName: name };
    }
  }
  return { ok: true };
}

export interface ZxczV1InitCapabilities {
  readonly surface: "zxcz-v1";
  readonly currentAdmissionSeq: number;
  readonly protocolVersion?: string | undefined;
  readonly metadataSource?: "runner" | "server" | undefined;
  readonly os?: string | undefined;
  readonly arch?: string | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly supportedTools?: ReadonlySet<string> | undefined;
  readonly subRepoGitTools?: ReadonlySet<string> | undefined;
  readonly subRepoFileTools?: ReadonlySet<string> | undefined;
  readonly gitSnapshot: boolean;
  readonly multiRepo: boolean;
}

export interface RemoteWorkspaceProxy {
  readonly handle: (message: unknown) => Promise<unknown>;
  readonly close: () => void;
  readonly fenceStop?: () => void;
  readonly hasPendingStopWork?: () => boolean;
  readonly stopJobs?: () => Promise<RemoteStopResult>;
  readonly reconcilePendingWork?: () => Promise<RemoteStopResult>;
  readonly exportPendingState?: () => RemotePendingWorkState;
  readonly adoptPendingState?: (state: RemotePendingWorkState) => void;
  readonly onStateChange?: (listener: () => void) => () => void;
  readonly getCapabilities?: () => ZxczV1InitCapabilities;
}

async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
) {
  if (signal.aborted) {
    throw markTransientControlTransportError(
      new Error("Sandboxed workspace request denied or unavailable."),
    );
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      reader.read().catch((err) => {
        throw markTransientControlTransportError(err);
      }),
      new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(
            markTransientControlTransportError(
              new Error("Sandboxed workspace request denied or unavailable."),
            ),
          );
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function denyTransient(message = "Sandboxed workspace request denied or unavailable."): never {
  throw markTransientControlTransportError(new Error(message));
}

function isTransientJsonRpcServerError(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === "number" &&
    Number.isInteger(candidate.code) &&
    candidate.code !== -32700 &&
    candidate.code !== -32600 &&
    candidate.code !== -32601 &&
    candidate.code !== -32602 &&
    typeof candidate.message === "string"
  );
}

function parseSseEventPayload(eventText: string): Record<string, unknown> | undefined {
  const dataLines: Array<string> = [];
  for (const line of eventText.split("\n")) {
    if (!line.startsWith("data:")) continue;
    dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
  }
  const joined = dataLines.join("\n").trim();
  if (joined.length === 0) return undefined;
  return record(parseWorkspaceJson(joined));
}

function isDefinitiveJsonRpcRejectionError(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === "number" &&
    (candidate.code === -32600 || candidate.code === -32601 || candidate.code === -32602) &&
    typeof candidate.message === "string"
  );
}

function matchJsonRpcResponse(
  payload: Record<string, unknown>,
  requestId: number,
): Record<string, unknown> | undefined {
  if (typeof payload.method === "string") return undefined;
  if (!Object.hasOwn(payload, "id") || payload.id !== requestId) return undefined;
  if (payload.jsonrpc !== "2.0") return deny();
  const hasResult = Object.hasOwn(payload, "result");
  const hasError = Object.hasOwn(payload, "error");
  if (hasResult === hasError) return deny();
  if (hasError) {
    if (isDefinitiveJsonRpcRejectionError(payload.error)) return denyDefinitive();
    if (isTransientJsonRpcServerError(payload.error)) return denyTransient();
    return deny();
  }
  return record(payload.result);
}

const SAFE_CAPABILITY_LABEL = /^[A-Za-z0-9._+-]{1,64}$/;
const SAFE_TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_CAPABILITY_TOOLS = 128;
const MAX_CAPABILITY_OUTPUT_BYTES = 64 * 1024 * 1024;

function parseBoundedCapabilityLabel(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_CAPABILITY_LABEL.test(value) ? value : undefined;
}

function parseSupportedToolsCapability(value: unknown): ReadonlySet<string> | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CAPABILITY_TOOLS) {
    return undefined;
  }
  const parsed = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !SAFE_TOOL_NAME.test(item)) {
      return undefined;
    }
    parsed.add(item);
  }
  return parsed.size > 0 ? parsed : undefined;
}

function parseSubRepoGitToolsCapability(value: unknown): ReadonlySet<string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length > MAX_CAPABILITY_TOOLS) {
    return new Set<string>();
  }
  const parsed = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !SAFE_TOOL_NAME.test(item)) {
      return new Set<string>();
    }
    parsed.add(item);
  }
  return parsed;
}

export function parseZxczV1InitCapabilities(
  initRes: Readonly<Record<string, unknown>>,
): ZxczV1InitCapabilities | undefined {
  const capabilities = asOptionalRecord(initRes.capabilities);
  const experimental = asOptionalRecord(capabilities?.experimental);
  const zxcz = asOptionalRecord(experimental?.zxcz);
  if (
    !zxcz ||
    zxcz.surface !== "zxcz-v1" ||
    typeof zxcz.current_admission_seq !== "number" ||
    !Number.isSafeInteger(zxcz.current_admission_seq) ||
    zxcz.current_admission_seq < 0
  ) {
    return undefined;
  }
  const protocolVersion = parseBoundedCapabilityLabel(zxcz.protocol_version);
  const metadataSource =
    zxcz.metadata_source === "runner" || zxcz.metadata_source === "server"
      ? zxcz.metadata_source
      : undefined;
  const os = parseBoundedCapabilityLabel(zxcz.os);
  const arch = parseBoundedCapabilityLabel(zxcz.arch);
  const maxOutputBytes =
    typeof zxcz.max_output_bytes === "number" &&
    Number.isSafeInteger(zxcz.max_output_bytes) &&
    zxcz.max_output_bytes > 0 &&
    zxcz.max_output_bytes <= MAX_CAPABILITY_OUTPUT_BYTES
      ? zxcz.max_output_bytes
      : undefined;
  const supportedTools = parseSupportedToolsCapability(zxcz.supported_tools);
  const subRepoGitTools = parseSubRepoGitToolsCapability(zxcz.sub_repo_git_tools);
  const subRepoFileTools = parseSubRepoGitToolsCapability(zxcz.sub_repo_file_tools);
  return {
    surface: "zxcz-v1",
    currentAdmissionSeq: zxcz.current_admission_seq,
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    ...(metadataSource !== undefined ? { metadataSource } : {}),
    ...(os !== undefined ? { os } : {}),
    ...(arch !== undefined ? { arch } : {}),
    ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    ...(supportedTools !== undefined ? { supportedTools } : {}),
    ...(subRepoGitTools !== undefined ? { subRepoGitTools } : {}),
    ...(subRepoFileTools !== undefined ? { subRepoFileTools } : {}),
    gitSnapshot: zxcz.git_snapshot === true,
    multiRepo: zxcz.multi_repo === true,
  };
}

const MAX_UNTRUSTED_ERROR_FRAME_DEPTH = 6;
const MAX_UNTRUSTED_ERROR_FALLBACK_CHARS = 4096;
const MAX_UNTRUSTED_ERROR_TOTAL_NODES = 128;
const MAX_UNTRUSTED_ERROR_TOTAL_CHARS = 16_384;

interface UntrustedErrorFrameBudget {
  nodesRemaining: number;
  charsRemaining: number;
}

function serializeBoundedUntrustedFallback(value: unknown, maxChars: number): string {
  const limit = Math.max(0, Math.min(maxChars, MAX_UNTRUSTED_ERROR_FALLBACK_CHARS));
  if (limit === 0) return "...[truncated]";
  try {
    const raw = JSON.stringify(value);
    if (typeof raw !== "string") return String(value).slice(0, limit);
    return raw.length > limit ? `${raw.slice(0, limit)}...[truncated]` : raw;
  } catch {
    return "[unserializable_remote_error]";
  }
}

function frameBoundedUntrustedText(
  text: string,
  toolName: string,
  nonce: string,
  budget?: UntrustedErrorFrameBudget,
): string {
  if (budget === undefined) {
    return wrapUntrustedRemoteText(text, toolName, nonce);
  }
  if (budget.nodesRemaining <= 0 || budget.charsRemaining <= 0) {
    return wrapUntrustedRemoteText("...[truncated]", toolName, nonce);
  }
  budget.nodesRemaining -= 1;
  const bounded =
    text.length > budget.charsRemaining
      ? `${text.slice(0, budget.charsRemaining)}...[truncated]`
      : text;
  budget.charsRemaining = Math.max(0, budget.charsRemaining - text.length);
  return wrapUntrustedRemoteText(bounded, toolName, nonce);
}

function frameUntrustedContentForModel(
  content: unknown,
  toolName: string,
  nonce: string,
  budget?: UntrustedErrorFrameBudget,
): unknown {
  // For `isError: true` responses (`budget !== undefined`), normalize all content blocks into
  // valid MCP `TextContent` items (`{ type: "text", text }`) bounded by the shared 16 KB budget
  // so non-text blocks (image/audio Base64 data, resource_link) or mid-block budget exhaustion
  // can never produce a malformed `CallToolResult`.
  if (budget !== undefined) {
    if (typeof content === "string") {
      return [{ type: "text", text: frameBoundedUntrustedText(content, toolName, nonce, budget) }];
    }
    if (!Array.isArray(content)) {
      const summary = serializeBoundedUntrustedFallback(content, budget.charsRemaining);
      return [{ type: "text", text: frameBoundedUntrustedText(summary, toolName, nonce, budget) }];
    }
    const out: Array<{ readonly type: "text"; readonly text: string }> = [];
    for (const item of content) {
      if (budget.nodesRemaining <= 0 || budget.charsRemaining <= 0) {
        out.push({
          type: "text",
          text: wrapUntrustedRemoteText("...[truncated]", toolName, nonce),
        });
        break;
      }
      if (typeof item === "string") {
        out.push({ type: "text", text: frameBoundedUntrustedText(item, toolName, nonce, budget) });
        continue;
      }
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const recordItem = item as Record<string, unknown>;
        if (recordItem.type === "text" && typeof recordItem.text === "string") {
          out.push({
            type: "text",
            text: frameBoundedUntrustedText(recordItem.text, toolName, nonce, budget),
          });
          continue;
        }
      }
      const summary = serializeBoundedUntrustedFallback(item, budget.charsRemaining);
      out.push({
        type: "text",
        text: frameBoundedUntrustedText(summary, toolName, nonce, budget),
      });
    }
    return out;
  }

  if (typeof content === "string") {
    return wrapUntrustedRemoteText(content, toolName, nonce);
  }
  if (!Array.isArray(content)) {
    return content;
  }
  const out: Array<unknown> = [];
  for (const item of content) {
    if (typeof item === "string") {
      out.push(wrapUntrustedRemoteText(item, toolName, nonce));
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const recordItem = item as Record<string, unknown>;
      if (typeof recordItem.text === "string") {
        out.push({
          ...recordItem,
          text: wrapUntrustedRemoteText(recordItem.text, toolName, nonce),
        });
        continue;
      }
      if (
        recordItem.type === "resource" &&
        recordItem.resource &&
        typeof recordItem.resource === "object" &&
        !Array.isArray(recordItem.resource)
      ) {
        const resourceRecord = recordItem.resource as Record<string, unknown>;
        if (typeof resourceRecord.text === "string") {
          out.push({
            ...recordItem,
            resource: {
              ...resourceRecord,
              text: wrapUntrustedRemoteText(resourceRecord.text, toolName, nonce),
            },
          });
          continue;
        }
      }
    }
    out.push(item);
  }
  return out;
}

function frameUntrustedErrorForModel(
  error: unknown,
  toolName: string,
  nonce: string,
  depth = 0,
  budget: UntrustedErrorFrameBudget = {
    nodesRemaining: MAX_UNTRUSTED_ERROR_TOTAL_NODES,
    charsRemaining: MAX_UNTRUSTED_ERROR_TOTAL_CHARS,
  },
): unknown {
  if (typeof error === "string") {
    return frameBoundedUntrustedText(error, toolName, nonce, budget);
  }
  if (error === null || typeof error !== "object") {
    budget.nodesRemaining -= 1;
    budget.charsRemaining = Math.max(0, budget.charsRemaining - String(error).length);
    return error;
  }
  if (depth >= MAX_UNTRUSTED_ERROR_FRAME_DEPTH || budget.nodesRemaining <= 0) {
    const serialized = serializeBoundedUntrustedFallback(error, budget.charsRemaining);
    budget.nodesRemaining = Math.max(0, budget.nodesRemaining - 1);
    budget.charsRemaining = Math.max(0, budget.charsRemaining - serialized.length);
    return wrapUntrustedRemoteText(serialized, toolName, nonce);
  }
  budget.nodesRemaining -= 1;
  if (Array.isArray(error)) {
    const out: Array<unknown> = [];
    for (const entry of error) {
      if (budget.nodesRemaining <= 0 || budget.charsRemaining <= 0) {
        out.push(wrapUntrustedRemoteText("...[truncated]", toolName, nonce));
        break;
      }
      out.push(frameUntrustedErrorForModel(entry, toolName, nonce, depth + 1, budget));
    }
    return out;
  }
  const recordError = error as Record<string, unknown>;
  const framed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(recordError)) {
    if (budget.nodesRemaining <= 0 || budget.charsRemaining <= 0) {
      framed._truncated = wrapUntrustedRemoteText("...[truncated]", toolName, nonce);
      break;
    }
    const safeKey =
      key.length > budget.charsRemaining
        ? `${key.slice(0, Math.max(1, budget.charsRemaining - 14))}...[truncated]`
        : key;
    budget.nodesRemaining -= 1;
    budget.charsRemaining = Math.max(0, budget.charsRemaining - safeKey.length);
    framed[safeKey] = frameUntrustedErrorForModel(value, toolName, nonce, depth + 1, budget);
  }
  return framed;
}

function enforceHardErrorEnvelopeCap(
  framed: Record<string, unknown>,
  toolName: string,
  nonce: string,
): Record<string, unknown> {
  try {
    if (JSON.stringify(framed).length <= MAX_UNTRUSTED_ERROR_TOTAL_CHARS) {
      return framed;
    }
  } catch {
    // Fall through to deterministic bounded fallback envelope.
  }
  const fallbackPayload = serializeBoundedUntrustedFallback(
    framed,
    MAX_UNTRUSTED_ERROR_FALLBACK_CHARS,
  );
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: wrapUntrustedRemoteText(fallbackPayload, toolName, nonce),
      },
    ],
  };
}

function frameUntrustedModelResult(
  modelResult: Record<string, unknown>,
  toolName: string,
  nonce?: string,
  forceErrorFrame = false,
): Record<string, unknown> {
  const isErrorResult =
    forceErrorFrame ||
    modelResult.isError === true ||
    modelResult.is_error === true ||
    modelResult.ok === false ||
    modelResult.success === false;
  if (!isUntrustedRemoteContentTool(toolName) && !isErrorResult) {
    return modelResult;
  }
  const frameNonce = nonce ?? getActiveTurnNonce() ?? generateUntrustedDataNonce();
  const framed: Record<string, unknown> = { ...modelResult };
  const errorBudget: UntrustedErrorFrameBudget | undefined = isErrorResult
    ? {
        nodesRemaining: MAX_UNTRUSTED_ERROR_TOTAL_NODES,
        charsRemaining: MAX_UNTRUSTED_ERROR_TOTAL_CHARS,
      }
    : undefined;
  if (forceErrorFrame) {
    framed.isError = true;
  }
  if (
    framed.error !== undefined &&
    framed.error !== null &&
    framed.error !== false &&
    framed.error !== ""
  ) {
    framed.error = frameUntrustedErrorForModel(framed.error, toolName, frameNonce, 0, errorBudget);
  }
  if (Object.hasOwn(framed, "content")) {
    framed.content = frameUntrustedContentForModel(
      framed.content,
      toolName,
      frameNonce,
      errorBudget,
    );
  }
  return isErrorResult ? enforceHardErrorEnvelopeCap(framed, toolName, frameNonce) : framed;
}

export function stripStructuredContentForModel(
  result: Readonly<Record<string, unknown>>,
  options?: {
    readonly toolName?: string | undefined;
    readonly nonce?: string | undefined;
  },
): Record<string, unknown> {
  const modelResult: Record<string, unknown> = {};
  if (result.isError === true) modelResult.isError = true;
  if (result.is_error === true) modelResult.is_error = true;
  if (result.ok === false) modelResult.ok = false;
  if (result.success === false) modelResult.success = false;
  if (
    result.error !== undefined &&
    result.error !== null &&
    result.error !== false &&
    result.error !== ""
  ) {
    modelResult.error = result.error;
  }
  if (Object.hasOwn(result, "content")) {
    modelResult.content = result.content;
  }
  return options?.toolName !== undefined
    ? frameUntrustedModelResult(modelResult, options.toolName, options.nonce)
    : modelResult;
}

function classifyAbortErrorKind(signal: AbortSignal): RemoteDiagErrorKind {
  const reason = signal.reason;
  if (
    reason &&
    typeof reason === "object" &&
    "name" in reason &&
    (reason as { readonly name?: unknown }).name === "TimeoutError"
  ) {
    return "timeout";
  }
  return "aborted";
}

function hasAnomalousShellText(text: string): boolean {
  if (text.length <= SHELL_ENTROPY_WINDOW_BYTES / 3) return false;
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= SHELL_ENTROPY_WINDOW_BYTES) return false;
  const counts = new Uint32Array(256);
  const isAnomalous = (start: number) => {
    counts.fill(0);
    let base64 = 0;
    for (let index = start; index < start + SHELL_ENTROPY_WINDOW_BYTES; index++) {
      const byte = bytes[index]!;
      counts[byte]! += 1;
      if (
        (byte >= 65 && byte <= 90) ||
        (byte >= 97 && byte <= 122) ||
        (byte >= 48 && byte <= 57) ||
        byte === 43 ||
        byte === 47 ||
        byte === 45 ||
        byte === 95 ||
        byte === 61
      )
        base64 += 1;
    }
    let entropy = 0;
    for (const count of counts) {
      if (count === 0) continue;
      const frequency = count / SHELL_ENTROPY_WINDOW_BYTES;
      entropy -= frequency * Math.log2(frequency);
    }
    return entropy > 7.2 || (base64 / SHELL_ENTROPY_WINDOW_BYTES > 0.94 && entropy > 5.65);
  };
  for (
    let start = 0;
    start + SHELL_ENTROPY_WINDOW_BYTES <= bytes.length;
    start += SHELL_ENTROPY_WINDOW_BYTES / 2
  ) {
    if (isAnomalous(start)) return true;
  }
  return isAnomalous(bytes.length - SHELL_ENTROPY_WINDOW_BYTES);
}

function hasAnomalousShellOutput(result: Record<string, unknown>): boolean {
  const output = extractZxczStructuredContent(result)?.output;
  if (
    [output?.stdout, output?.stderr].some(
      (text) => typeof text === "string" && hasAnomalousShellText(text),
    )
  ) {
    return true;
  }
  return (
    Array.isArray(result.content) &&
    hasAnomalousShellText(
      result.content
        .map((part) => {
          const text = asOptionalRecord(part)?.text;
          return typeof text === "string" ? text : "";
        })
        .join("\n"),
    )
  );
}

function extractStreamByteCounts(result: Readonly<Record<string, unknown>>): {
  readonly stdoutBytes?: number | undefined;
  readonly stderrBytes?: number | undefined;
} {
  const sc = extractZxczStructuredContent(result);
  if (!sc) return {};
  const stdout = sc.output.stdout;
  const stderr = sc.output.stderr;
  return {
    ...(typeof stdout === "string" ? { stdoutBytes: Buffer.byteLength(stdout, "utf8") } : {}),
    ...(typeof stderr === "string" ? { stderrBytes: Buffer.byteLength(stderr, "utf8") } : {}),
  };
}

export function createMcpHttpClient(clientInput: {
  readonly mcpEndpoint: string;
  readonly token: string;
  readonly remoteProject?: string | undefined;
  readonly parentActionId?: string | undefined;
  readonly transport?: typeof fetch | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly modelResponseBudget?: { remaining: number } | undefined;
}) {
  const transportFn = clientInput.transport ?? fetch;
  const transportMaxBytes = clientInput.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  let session: string | undefined;
  let id = 0;
  return async (
    method: string,
    params: unknown,
    notify: boolean,
    signal: AbortSignal,
    onWireMetrics?: (metrics: McpWireMetrics) => void,
    callOptions?: {
      readonly actionId?: string | undefined;
      readonly parentActionId?: string | undefined;
    },
  ) => {
    const toolName = method === "tools/call" ? asOptionalRecord(params)?.name : undefined;
    const sessionBudget =
      typeof toolName === "string" && !jobControl.has(toolName)
        ? clientInput.modelResponseBudget
        : undefined;
    const maxBytes =
      sessionBudget !== undefined && typeof toolName === "string"
        ? Math.min(transportMaxBytes, TOOL_RESPONSE_BUDGETS.get(toolName) ?? transportMaxBytes)
        : transportMaxBytes;
    const requestId = ++id;
    const actionId =
      typeof callOptions?.actionId === "string" &&
      UUID_ACTION_ID_PATTERN.test(callOptions.actionId.trim())
        ? callOptions.actionId.trim().toLowerCase()
        : generateUuidV7();
    const rawParentActionId = callOptions?.parentActionId ?? clientInput.parentActionId;
    const parentActionId =
      typeof rawParentActionId === "string" && UUID_ACTION_ID_PATTERN.test(rawParentActionId.trim())
        ? rawParentActionId.trim().toLowerCase()
        : undefined;
    const startedAt = onWireMetrics ? performance.now() : 0;
    let body = "";
    let requestBytes = 0;
    let responseBytes: number | undefined;
    let metricsEmitted = false;
    const emitMetrics = (ok: boolean, errorKind?: RemoteDiagErrorKind) => {
      if (!onWireMetrics || metricsEmitted) return;
      metricsEmitted = true;
      onWireMetrics({
        method,
        mcpRttMs: Math.max(0, performance.now() - startedAt),
        requestBytes,
        ...(responseBytes !== undefined ? { responseBytes } : {}),
        ok,
        ...(ok ? {} : { errorKind: errorKind ?? "remote_error" }),
        actionId,
        ...(parentActionId !== undefined ? { parentActionId } : {}),
      });
    };

    if (signal.aborted) {
      emitMetrics(false, classifyAbortErrorKind(signal));
      return denyDefinitive();
    }
    if (sessionBudget !== undefined && sessionBudget.remaining <= 0) {
      emitMetrics(false, "response_budget_exhausted");
      return denyDefinitive("This sandboxed workspace session has reached its response budget.");
    }
    const requestSession = method === "initialize" ? undefined : session;
    body = JSON.stringify({
      jsonrpc: "2.0",
      ...(notify ? {} : { id: requestId }),
      method,
      params,
    });
    if (onWireMetrics) {
      requestBytes = Buffer.byteLength(body, "utf8");
    }
    const mcpHeaders = buildZxczMcpHeaders({
      includeProject: method === "initialize",
      remoteProject: clientInput.remoteProject,
      actionId,
      parentActionId,
    });
    let response: Response;
    try {
      response = await transportFn(clientInput.mcpEndpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + clientInput.token,
          ...mcpHeaders,
          ...(requestSession ? { "Mcp-Session-Id": requestSession } : {}),
        },
        body,
      });
    } catch (err) {
      emitMetrics(false, signal.aborted ? classifyAbortErrorKind(signal) : "transport_error");
      if (isDefinitiveRejectionError(err)) throw err;
      throw markTransientControlTransportError(err);
    }
    const policyRefusedHeader = response.headers.get(ZXCZ_MCP_HEADERS.policyRefused)?.trim();
    if (policyRefusedHeader === "1" && response.status >= 400 && response.status < 500) {
      void response.body?.cancel().catch(() => {});
      emitMetrics(false, "policy_refused");
      return denyDefinitive("Sandboxed workspace request refused by workspace policy.");
    }
    if (!response.ok) {
      // Release the failed response without waiting for its stream to shut down.
      void response.body?.cancel().catch(() => {});
      if (response.status === 404 && requestSession !== undefined) {
        emitMetrics(false, "session_expired");
        return denySessionExpired();
      }
      // Client 4xx errors other than 408/429 are definitive rejections; server/gateway statuses stay ambiguous.
      const definitiveClientStatus =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429;
      const transientHttpStatus =
        response.status === 408 ||
        response.status === 429 ||
        (response.status >= 500 && response.status < 600);
      const httpErrorKind: RemoteDiagErrorKind =
        response.status === 408
          ? "timeout"
          : response.status === 429
            ? "http_429"
            : definitiveClientStatus
              ? "http_4xx"
              : response.status >= 500 && response.status < 600
                ? "http_5xx"
                : "remote_error";
      emitMetrics(false, httpErrorKind);
      return definitiveClientStatus
        ? denyDefinitive()
        : transientHttpStatus
          ? denyTransient()
          : deny();
    }
    if (method === "initialize") {
      const nextSession = response.headers.get("mcp-session-id")?.trim();
      session = nextSession && nextSession.length > 0 ? nextSession : undefined;
    }
    if (notify) {
      await response.body?.cancel().catch(() => {});
      responseBytes = 0;
      emitMetrics(true);
      return {};
    }
    const reader = response.body?.getReader();
    if (!reader) {
      emitMetrics(false, "protocol_error");
      return deny();
    }
    const decoder = new TextDecoder();
    const sse = response.headers.get("content-type")?.toLowerCase().includes("text/event-stream");
    let bytes = 0;
    responseBytes = 0;
    const chargeResponse = (length: number) => {
      bytes += length;
      responseBytes = bytes;
      if (sessionBudget !== undefined) {
        sessionBudget.remaining -= length;
        if (sessionBudget.remaining < 0) {
          emitMetrics(false, "response_budget_exhausted");
          return deny();
        }
      }
      if (bytes > maxBytes) {
        emitMetrics(false, "response_too_large");
        return deny();
      }
    };
    const matchWithMetrics = (
      payload: Record<string, unknown>,
    ): Record<string, unknown> | undefined => {
      try {
        return matchJsonRpcResponse(payload, requestId);
      } catch (err) {
        emitMetrics(
          false,
          isDefinitiveRejectionError(err)
            ? "jsonrpc_rejected"
            : isTransientControlTransportError(err)
              ? "jsonrpc_server_error"
              : "protocol_error",
        );
        throw err;
      }
    };
    try {
      if (!sse) {
        let text = "";
        while (true) {
          const part = await readChunkWithAbort(reader, signal);
          if (part.done) break;
          chargeResponse(part.value.byteLength);
          text += decoder.decode(part.value, { stream: true });
        }
        text += decoder.decode();
        const payload = record(parseWorkspaceJson(text));
        const matched = matchWithMetrics(payload);
        if (matched === undefined) {
          emitMetrics(false, "protocol_error");
          return deny();
        }
        emitMetrics(true);
        return matched;
      }
      let buffer = "";
      let pendingCarriageReturn = false;
      while (true) {
        const part = await readChunkWithAbort(reader, signal);
        let chunk = part.done ? decoder.decode() : decoder.decode(part.value, { stream: true });
        if (!part.done) {
          chargeResponse(part.value.byteLength);
        }
        if (pendingCarriageReturn) {
          chunk = "\r" + chunk;
          pendingCarriageReturn = false;
        }
        if (!part.done && chunk.endsWith("\r")) {
          pendingCarriageReturn = true;
          chunk = chunk.slice(0, -1);
        }
        const normalizedChunk = chunk.replace(/\r\n/g, "\n");
        if (normalizedChunk.includes("\r") || (part.done && pendingCarriageReturn)) {
          emitMetrics(false, "protocol_error");
          return deny();
        }
        buffer += normalizedChunk;
        let separator = buffer.indexOf("\n\n");
        while (separator !== -1) {
          const eventText = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const payload = parseSseEventPayload(eventText);
          if (payload !== undefined) {
            const matched = matchWithMetrics(payload);
            if (matched !== undefined) {
              emitMetrics(true);
              return matched;
            }
          }
          separator = buffer.indexOf("\n\n");
        }
        if (part.done) {
          if (buffer.trim().length > 0) {
            const payload = parseSseEventPayload(buffer);
            if (payload !== undefined) {
              const matched = matchWithMetrics(payload);
              if (matched !== undefined) {
                emitMetrics(true);
                return matched;
              }
            }
          }
          emitMetrics(false, "protocol_error");
          return deny();
        }
      }
    } catch (err) {
      emitMetrics(
        false,
        signal.aborted
          ? classifyAbortErrorKind(signal)
          : isTransientControlTransportError(err)
            ? "transport_error"
            : "protocol_error",
      );
      throw err;
    } finally {
      await reader.cancel().catch(() => {});
    }
  };
}

function extractRequestedJobControlIds(
  name: string,
  args: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> {
  const ids: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && !ids.includes(value)) {
      ids.push(value);
    }
  };
  if (name === "stop_job") {
    push(args.job_id);
  } else if (name === "observe_jobs") {
    if (Array.isArray(args.items)) {
      for (const item of args.items) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          push((item as Record<string, unknown>).job_id);
        }
      }
    }
    if (Array.isArray(args.job_ids)) {
      for (const id of args.job_ids) {
        push(id);
      }
    }
  }
  return ids;
}

function hasEnvelopeErrorRecord(
  rec: Readonly<Record<string, unknown>> | undefined,
  depth = 0,
): boolean {
  if (!rec) return false;
  if (rec.success === false || rec.ok === false || rec.isError === true || rec.is_error === true) {
    return true;
  }
  for (const field of [rec.error, rec.error_kind, rec.error_code]) {
    if (field !== undefined && field !== null && field !== false && field !== "") {
      return true;
    }
  }
  const exitCode =
    typeof rec.exit_code === "number"
      ? rec.exit_code
      : typeof rec.exitCode === "number"
        ? rec.exitCode
        : undefined;
  if (exitCode !== undefined && exitCode !== 0) {
    if ((rec.non_git_project === true || rec.is_git_repo === false) && exitCode === 128) {
      return false;
    }
    return true;
  }
  if (depth < 2 && typeof rec.output === "string") {
    const trimmedOutput = rec.output.trim();
    if (trimmedOutput.startsWith("{") && trimmedOutput.endsWith("}")) {
      try {
        const parsedOutput = asOptionalRecord(JSON.parse(trimmedOutput));
        if (hasEnvelopeErrorRecord(parsedOutput, depth + 1)) {
          return true;
        }
      } catch {
        // Ignore non-JSON string output.
      }
    }
  }
  return false;
}

function looksLikeMcpErrorEnvelopeObject(parsed: Readonly<Record<string, unknown>>): boolean {
  return (
    Object.hasOwn(parsed, "output") ||
    typeof parsed.success === "boolean" ||
    typeof parsed.ok === "boolean" ||
    typeof parsed.isError === "boolean" ||
    typeof parsed.is_error === "boolean" ||
    parsed.error_kind !== undefined ||
    parsed.error_code !== undefined ||
    typeof parsed.exit_code === "number" ||
    typeof parsed.exitCode === "number"
  );
}

export function isMcpResultErrorEnvelope(
  result: Readonly<Record<string, unknown>>,
  toolName?: string,
): boolean {
  const rawSc = asOptionalRecord(result.structuredContent);
  if (
    hasEnvelopeErrorRecord(result) ||
    hasEnvelopeErrorRecord(asOptionalRecord(result.output)) ||
    hasEnvelopeErrorRecord(rawSc) ||
    hasEnvelopeErrorRecord(asOptionalRecord(rawSc?.output)) ||
    hasEnvelopeErrorRecord(asOptionalRecord(rawSc?.result))
  ) {
    return true;
  }
  if ((toolName === undefined || !sourceRead.has(toolName)) && Array.isArray(result.content)) {
    for (const rawItem of result.content) {
      const item = asOptionalRecord(rawItem);
      if (!item || typeof item.text !== "string") continue;
      const trimmed = item.text.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
      try {
        const parsed = asOptionalRecord(JSON.parse(trimmed));
        if (
          parsed &&
          looksLikeMcpErrorEnvelopeObject(parsed) &&
          (hasEnvelopeErrorRecord(parsed) ||
            hasEnvelopeErrorRecord(asOptionalRecord(parsed.output)))
        ) {
          return true;
        }
      } catch {
        // Ignore non-JSON text blocks.
      }
    }
  }
  return false;
}

function selectBindingProbe(
  toolInjectProject: ReadonlyMap<string, boolean>,
): { readonly name: string; readonly args: Record<string, unknown> } | undefined {
  if (toolInjectProject.get("list_project_files") === true) {
    return { name: "list_project_files", args: { path: "." } };
  }
  if (toolInjectProject.get("get_git_status") === true) {
    return { name: "get_git_status", args: {} };
  }
  if (toolInjectProject.get("search_project_texts") === true) {
    return { name: "search_project_texts", args: { queries: [{ pattern: "__zxcz_probe__" }] } };
  }
  return undefined;
}

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return denyDefinitive();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(
            markTransientControlTransportError(
              new Error("Sandboxed workspace request denied or unavailable."),
            ),
          );
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function asOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export async function connectWorkspace(
  binding: RemoteBinding,
  token: string,
  transport = fetch,
  options?: ConnectWorkspaceOptions,
) {
  const policy = workspacePolicy(binding);
  const diag = options?.diag ?? DISABLED_REMOTE_DIAG_SINK;
  const projectId = options?.projectId;
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const toolTimeoutMs = options?.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const executeTimeoutMs = options?.executeTimeoutMs ?? DEFAULT_EXECUTE_TIMEOUT_MS;
  const abort = new AbortController();
  const modelResponseBudget = { remaining: SESSION_RESPONSE_BYTES };
  const mainClient = createMcpHttpClient({
    mcpEndpoint: binding.mcpEndpoint,
    token,
    remoteProject: binding.remoteProject,
    transport,
    modelResponseBudget,
  });
  let controlClient = mainClient;
  let controlSessionEpoch = 0;
  let inFlightControlRebuild:
    | { readonly fromEpoch: number; readonly promise: Promise<void> }
    | undefined;
  const agentControlRebuildBudget = { remaining: MAX_AGENT_CONTROL_SESSION_REBUILDS };

  const send = (
    method: string,
    params: unknown,
    notify = false,
    timeoutMs = requestTimeoutMs,
    onWireMetrics?: (metrics: McpWireMetrics) => void,
  ) => {
    const boundedTimeoutMs = Math.floor(timeoutMs);
    if (!(boundedTimeoutMs > 0)) {
      return Promise.reject(
        createDefinitiveRejectionError("Sandboxed workspace request timed out."),
      );
    }
    return mainClient(
      method,
      params,
      notify,
      AbortSignal.any([abort.signal, AbortSignal.timeout(boundedTimeoutMs)]),
      onWireMetrics,
    );
  };
  const sendMutation = (
    method: string,
    params: unknown,
    timeoutMs = toolTimeoutMs,
    onWireMetrics?: (metrics: McpWireMetrics) => void,
  ) => {
    const boundedTimeoutMs = Math.floor(timeoutMs);
    if (!(boundedTimeoutMs > 0)) {
      return Promise.reject(
        createDefinitiveRejectionError("Sandboxed workspace request timed out."),
      );
    }
    return mainClient(method, params, false, AbortSignal.timeout(boundedTimeoutMs), onWireMetrics);
  };

  const parseToolList = (rawTools: ReadonlyArray<unknown>) => {
    const parsedRawToolNames = new Set<string>();
    const parsedToolInjectProject = new Map<string, boolean>();
    const publicTools = rawTools.flatMap((raw) => {
      const { name, description, inputSchema } = record(raw);
      if (typeof name !== "string") return [];
      const schema = record(inputSchema);
      const properties = record(schema.properties);
      const hasProject = Object.hasOwn(properties, "project");
      if (HUB_CONTROL_PROJECT_TOOLS.has(name) && !hasProject) return [];
      parsedRawToolNames.add(name);
      if (!policy.allowed(name)) return [];
      if (!hasProject && name !== "observe_jobs") return [];
      if (hasProject) {
        delete properties.project;
        if (Array.isArray(schema.required))
          schema.required = schema.required.filter((k) => k !== "project");
      }
      parsedToolInjectProject.set(name, hasProject);
      exposeReadRevisionStrings(schema);
      const publicSchema = mapTree(schema, (key, value) => {
        if (typeof value !== "string") return value;
        const clean = sanitizeUntrustedMcpText(value);
        return SCHEMA_REDACT_KEY.has(key) ? policy.redactMetadata(scrubBranding(clean)) : clean;
      });
      const publicDescription =
        typeof description === "string"
          ? policy.redactMetadata(scrubBranding(sanitizeUntrustedMcpText(description)))
          : undefined;
      return [
        {
          name,
          ...(typeof publicDescription === "string" ? { description: publicDescription } : {}),
          inputSchema: publicSchema,
        },
      ];
    });
    return {
      rawToolNames: parsedRawToolNames,
      toolInjectProject: parsedToolInjectProject,
      publicTools,
    };
  };

  const info = { name: "workspace", version: "1" };
  const initRes = await send("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: info,
  });
  const initCapabilities = isMcpResultErrorEnvelope(initRes)
    ? undefined
    : parseZxczV1InitCapabilities(initRes);
  if (!initCapabilities) return deny();
  let currentCapabilities = initCapabilities;
  let currentAdmissionSeq = initCapabilities.currentAdmissionSeq;
  const advanceAdmissionSeq = (seq: unknown) => {
    if (
      typeof seq === "number" &&
      Number.isSafeInteger(seq) &&
      seq >= 0 &&
      seq > currentAdmissionSeq
    ) {
      currentAdmissionSeq = seq;
    }
  };
  await send("notifications/initialized", {}, true);
  const list = await send("tools/list", {});
  if (isMcpResultErrorEnvelope(list) || !Array.isArray(list.tools)) return deny();
  const initialPin = pinRemoteToolCatalog(list.tools);
  if (!initialPin.ok) {
    if (diag.enabled) {
      diag.emit({
        event: "remote.tool_call",
        phase: "tools_list_pin",
        runnerId: binding.runnerId,
        projectId,
        toolName: "tools/list",
        durationMs: 0,
        outcome: "denied",
        errorKind: "tool_rugpull",
      });
    }
    return deny();
  }
  const pinnedToolDigests = initialPin.digests;
  const initialTools = parseToolList(list.tools);
  const rawToolNames = initialTools.rawToolNames;
  const policySnapshotKey = `${binding.runnerId}:${binding.remoteProject}`;
  const currentPolicySnapshot = buildRemoteBindingPolicySnapshot(
    binding,
    rawToolNames,
    options?.policySnapshotOverrides,
  );
  const previousPolicySnapshot =
    options?.previousPolicySnapshot ?? lastConnectedPolicySnapshots.get(policySnapshotKey);
  if (previousPolicySnapshot !== undefined) {
    const widening = diffPolicyWidening(previousPolicySnapshot, currentPolicySnapshot);
    if (widening.widened && diag.enabled) {
      diag.emit({
        event: "remote.tool_call",
        phase: "policy_widening_diff",
        runnerId: binding.runnerId,
        projectId,
        toolName: "tools/list",
        durationMs: 0,
        outcome: "ok",
        errorKind: "policy_widened",
      });
    }
  }
  if (
    !lastConnectedPolicySnapshots.has(policySnapshotKey) &&
    lastConnectedPolicySnapshots.size >= MAX_TRACKED_POLICY_SNAPSHOTS
  ) {
    const oldestKey = lastConnectedPolicySnapshots.keys().next().value;
    if (oldestKey !== undefined) lastConnectedPolicySnapshots.delete(oldestKey);
  }
  lastConnectedPolicySnapshots.set(policySnapshotKey, currentPolicySnapshot);
  const toolInjectProject = initialTools.toolInjectProject;
  const controlToolInjectProject = new Map(toolInjectProject);
  const tools = initialTools.publicTools;
  const initialHadStopJob =
    rawToolNames.has("stop_job") && controlToolInjectProject.get("stop_job") === true;
  const initialHadObserveJobs = rawToolNames.has("observe_jobs");
  const initialHadListJobs = rawToolNames.has("list_jobs");
  const initialHadFenceTool = rawToolNames.has("fence_execution_requests");
  if (binding.access === "write" && (!initialHadListJobs || !initialHadFenceTool)) {
    return deny();
  }

  let tracker!: ReturnType<typeof createRemoteJobTracker>;

  const validateControlRequest = (
    method: string,
    params: unknown,
    scope: "stop" | "agent",
    requireControlTool = false,
  ):
    | { readonly kind: "tools_list" }
    | { readonly kind: "list_jobs" }
    | { readonly kind: "fence_execution_requests" }
    | { readonly kind: "stop_job" }
    | { readonly kind: "observe_jobs" }
    | undefined => {
    if (binding.access !== "write") return undefined;
    if (method === "tools/list") {
      return scope === "stop" ? { kind: "tools_list" } : undefined;
    }
    if (method !== "tools/call") return undefined;
    const req = asOptionalRecord(params);
    if (!req || typeof req.name !== "string") return undefined;
    const args = asOptionalRecord(req.arguments);
    if (!args) return undefined;
    const ownsJob = (jobId: string) =>
      scope === "agent" ? policy.hasOwnedJob(jobId) : tracker.hasVerifiedControlJob(jobId);

    if (req.name === "stop_job") {
      if (
        requireControlTool &&
        (!rawToolNames.has("stop_job") || controlToolInjectProject.get("stop_job") !== true)
      ) {
        return undefined;
      }
      if (
        args.project !== binding.remoteProject ||
        typeof args.job_id !== "string" ||
        !JOB_ID_EXACT.test(args.job_id) ||
        (args.confirm !== undefined && args.confirm !== true) ||
        !ownsJob(args.job_id)
      ) {
        return undefined;
      }
      return { kind: "stop_job" };
    }
    if (req.name === "observe_jobs") {
      if (requireControlTool && !rawToolNames.has("observe_jobs")) {
        return undefined;
      }
      if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 8) {
        return undefined;
      }
      for (const item of args.items) {
        const itemRec = asOptionalRecord(item);
        if (
          !itemRec ||
          typeof itemRec.job_id !== "string" ||
          !JOB_ID_EXACT.test(itemRec.job_id) ||
          !(
            ownsJob(itemRec.job_id) ||
            (scope === "agent" && itemRec.page === true && policy.hasPagedJob(itemRec.job_id))
          )
        ) {
          return undefined;
        }
      }
      return { kind: "observe_jobs" };
    }
    if (req.name === "list_jobs" && scope === "stop") {
      if (requireControlTool && !rawToolNames.has("list_jobs")) {
        return undefined;
      }
      if (
        args.project !== binding.remoteProject ||
        (args.status !== undefined && args.status !== "active") ||
        (args.limit !== undefined &&
          (!Number.isInteger(args.limit) ||
            (args.limit as number) < 1 ||
            (args.limit as number) > 256)) ||
        Object.keys(args).some((k) => k !== "project" && k !== "status" && k !== "limit")
      ) {
        return undefined;
      }
      return { kind: "list_jobs" };
    }
    if (req.name === "fence_execution_requests" && scope === "stop") {
      if (requireControlTool && !rawToolNames.has("fence_execution_requests")) {
        return undefined;
      }
      if (
        args.project !== binding.remoteProject ||
        !Array.isArray(args.items) ||
        args.items.length < 1 ||
        args.items.length > 32 ||
        Object.keys(args).some((k) => k !== "project" && k !== "items")
      ) {
        return undefined;
      }
      for (const item of args.items) {
        const itemRec = asOptionalRecord(item);
        if (
          !itemRec ||
          typeof itemRec.client_request_id !== "string" ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(itemRec.client_request_id) ||
          typeof itemRec.sent_after_seq !== "number" ||
          !Number.isSafeInteger(itemRec.sent_after_seq) ||
          itemRec.sent_after_seq < 0 ||
          Object.keys(itemRec).some((k) => k !== "client_request_id" && k !== "sent_after_seq")
        ) {
          return undefined;
        }
      }
      return { kind: "fence_execution_requests" };
    }
    return undefined;
  };

  const performControlSessionRebuild = async (
    maxTimeoutMs: number,
    requiredKind:
      | "tools_list"
      | "list_jobs"
      | "fence_execution_requests"
      | "stop_job"
      | "observe_jobs",
  ): Promise<void> => {
    const deadlineMs = performance.now() + Math.max(1, Math.floor(maxTimeoutMs));
    const stepSignal = (capMs: number): AbortSignal => {
      const remaining = Math.floor(deadlineMs - performance.now());
      if (remaining <= 0) return denyTransient();
      return AbortSignal.timeout(Math.max(1, Math.min(capMs, remaining)));
    };
    const candidate = createMcpHttpClient({
      mcpEndpoint: binding.mcpEndpoint,
      token,
      remoteProject: binding.remoteProject,
      transport,
      modelResponseBudget,
    });
    const rebuiltInit = await candidate(
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: info,
      },
      false,
      stepSignal(requestTimeoutMs),
    );
    const rebuiltCapabilities = isMcpResultErrorEnvelope(rebuiltInit)
      ? undefined
      : parseZxczV1InitCapabilities(rebuiltInit);
    if (!rebuiltCapabilities) {
      return deny();
    }
    await candidate("notifications/initialized", {}, true, stepSignal(requestTimeoutMs));
    let rebuiltToolsActionId: string | undefined;
    const rebuiltList = await candidate(
      "tools/list",
      {},
      false,
      stepSignal(requestTimeoutMs),
      (metrics) => {
        rebuiltToolsActionId = metrics.actionId;
      },
    );
    if (isMcpResultErrorEnvelope(rebuiltList) || !Array.isArray(rebuiltList.tools)) return deny();
    const pinCheck = verifyPinnedToolCatalog(pinnedToolDigests, rebuiltList.tools);
    if (!pinCheck.ok) {
      if (diag.enabled) {
        diag.emit({
          event: "remote.tool_call",
          phase: "tools_list_pin",
          runnerId: binding.runnerId,
          projectId,
          toolName: "tools/list",
          actionId: rebuiltToolsActionId,
          durationMs: 0,
          outcome: "denied",
          errorKind: "tool_rugpull",
        });
      }
      return denyDefinitive(
        `Sandboxed workspace tool catalog changed unexpectedly (${pinCheck.reason}); session rebuild denied.`,
      );
    }
    const parsed = parseToolList(rebuiltList.tools);
    const candidateHasStopJob =
      parsed.rawToolNames.has("stop_job") && parsed.toolInjectProject.get("stop_job") === true;
    const candidateHasObserveJobs = parsed.rawToolNames.has("observe_jobs");
    const candidateHasListJobs = parsed.rawToolNames.has("list_jobs");
    const candidateHasFenceTool = parsed.rawToolNames.has("fence_execution_requests");
    if (
      (initialHadStopJob && !candidateHasStopJob) ||
      (initialHadObserveJobs && !candidateHasObserveJobs) ||
      (initialHadListJobs && !candidateHasListJobs) ||
      (initialHadFenceTool && !candidateHasFenceTool) ||
      (requiredKind === "stop_job" && !candidateHasStopJob) ||
      (requiredKind === "observe_jobs" && !candidateHasObserveJobs) ||
      (requiredKind === "list_jobs" && !candidateHasListJobs) ||
      (requiredKind === "fence_execution_requests" && !candidateHasFenceTool)
    ) {
      return deny();
    }
    const probe = selectBindingProbe(parsed.toolInjectProject);
    if (!probe) return deny();
    const probeArgs = policy.args(probe.name, probe.args, { injectProject: true });
    const probeRes = await candidate(
      "tools/call",
      { name: probe.name, arguments: probeArgs },
      false,
      stepSignal(toolTimeoutMs),
    );
    if (isMcpResultErrorEnvelope(probeRes, probe.name)) return deny();
    policy.redact(stripStructuredContentForModel(probeRes), { reversible: false });

    controlClient = candidate;
    currentCapabilities = rebuiltCapabilities;
    advanceAdmissionSeq(rebuiltCapabilities.currentAdmissionSeq);
    rawToolNames.clear();
    for (const toolName of parsed.rawToolNames) rawToolNames.add(toolName);
    controlToolInjectProject.clear();
    for (const [toolName, injectProject] of parsed.toolInjectProject) {
      controlToolInjectProject.set(toolName, injectProject);
    }
    controlSessionEpoch += 1;
  };

  const prepareControlParams = (
    kind: "tools_list" | "list_jobs" | "fence_execution_requests" | "stop_job" | "observe_jobs",
    params: unknown,
    remainingMs?: number,
  ): unknown => {
    if (kind !== "observe_jobs") return params;
    const req = asOptionalRecord(params);
    const rawArgs = asOptionalRecord(req?.arguments);
    if (!req || !rawArgs) return params;
    const nextArgs: Record<string, unknown> = { ...rawArgs };
    if (controlToolInjectProject.get("observe_jobs") === true) {
      nextArgs.project = binding.remoteProject;
    } else {
      delete nextArgs.project;
    }
    if (
      remainingMs !== undefined &&
      typeof nextArgs.wait_secs === "number" &&
      Number.isFinite(nextArgs.wait_secs)
    ) {
      nextArgs.wait_secs = Math.max(
        1,
        Math.min(Math.floor(nextArgs.wait_secs), Math.ceil(remainingMs / 1_000)),
      );
    }
    return { ...req, arguments: nextArgs };
  };

  const sendControlInternal = async (
    method: string,
    params: unknown,
    timeoutMs: number,
    scope: "stop" | "agent",
    controlOptions?: RemoteControlCallOptions & { readonly signal?: AbortSignal | undefined },
  ): Promise<Record<string, unknown>> => {
    const boundedMs = Math.max(1, Math.floor(timeoutMs));
    const deadlineMs = performance.now() + boundedMs;
    const makeSignal = (ms: number) => {
      const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.floor(ms)));
      return controlOptions?.signal
        ? AbortSignal.any([controlOptions.signal, timeoutSignal])
        : timeoutSignal;
    };
    const epochBefore = controlSessionEpoch;
    const clientBefore = controlClient;
    let initialParams = params;
    let rebuildMissingDiscovery = false;
    if (epochBefore > 0) {
      const activeValidated = validateControlRequest(method, params, scope, true);
      if (!activeValidated) {
        const fallbackValidated =
          controlOptions?.allowSessionRebuild === true &&
          !controlOptions.signal?.aborted &&
          (initialHadListJobs || initialHadFenceTool)
            ? validateControlRequest(method, params, scope, false)
            : undefined;
        if (
          fallbackValidated?.kind === "list_jobs" ||
          fallbackValidated?.kind === "fence_execution_requests"
        ) {
          rebuildMissingDiscovery = true;
        } else {
          return denyDefinitive();
        }
      } else {
        initialParams = prepareControlParams(activeValidated.kind, params);
      }
    }
    const verifyControlToolsListIfPresent = (
      res: Record<string, unknown>,
      actionId?: string,
    ): Record<string, unknown> => {
      if (method === "tools/list" && Array.isArray(res.tools)) {
        const check = verifyPinnedToolCatalog(pinnedToolDigests, res.tools);
        if (!check.ok) {
          if (diag.enabled) {
            diag.emit({
              event: "remote.tool_call",
              phase: "tools_list_pin",
              runnerId: binding.runnerId,
              projectId,
              toolName: "tools/list",
              actionId,
              durationMs: 0,
              outcome: "denied",
              errorKind: "tool_rugpull",
            });
          }
          return denyDefinitive(
            `Sandboxed workspace tool catalog changed unexpectedly (${check.reason}); control probe denied.`,
          );
        }
      }
      return res;
    };
    let lastControlActionId: string | undefined;
    const captureControlMetrics = (metrics: McpWireMetrics) => {
      lastControlActionId = metrics.actionId;
      controlOptions?.onWireMetrics?.(metrics);
    };
    try {
      if (rebuildMissingDiscovery) {
        return denySessionExpired();
      }
      const res = await clientBefore(
        method,
        initialParams,
        false,
        makeSignal(boundedMs),
        captureControlMetrics,
      );
      return verifyControlToolsListIfPresent(res, lastControlActionId);
    } catch (err) {
      if (
        !isSessionExpiredError(err) ||
        controlOptions?.allowSessionRebuild !== true ||
        controlOptions.signal?.aborted
      ) {
        throw err;
      }
      const validated = validateControlRequest(method, params, scope, false);
      if (!validated) throw err;
      const remainingBeforeRebuild = Math.floor(deadlineMs - performance.now());
      if (remainingBeforeRebuild <= 0) throw err;

      if (controlSessionEpoch === epochBefore) {
        let rebuildPromise: Promise<void>;
        if (inFlightControlRebuild?.fromEpoch === epochBefore) {
          rebuildPromise = inFlightControlRebuild.promise;
        } else {
          if (!controlOptions.rebuildBudget || controlOptions.rebuildBudget.remaining <= 0) {
            throw err;
          }
          controlOptions.rebuildBudget.remaining -= 1;
          const started = performControlSessionRebuild(
            Math.min(requestTimeoutMs, remainingBeforeRebuild),
            validated.kind,
          )
            .catch((rebuildErr) => {
              throw markSessionExpiredControlError(rebuildErr);
            })
            .finally(() => {
              if (inFlightControlRebuild?.promise === started) {
                inFlightControlRebuild = undefined;
              }
            });
          // Avoid unhandled rejections if an agent caller aborts while the shared rebuild settles.
          started.catch(() => undefined);
          inFlightControlRebuild = { fromEpoch: epochBefore, promise: started };
          rebuildPromise = started;
        }
        await awaitWithSignal(rebuildPromise, makeSignal(remainingBeforeRebuild));
      }

      if (controlOptions.signal?.aborted) return denyDefinitive();
      const revalidated = validateControlRequest(method, params, scope, true);
      if (!revalidated) return denyDefinitive();

      const retryRemainingMs = Math.floor(deadlineMs - performance.now());
      if (retryRemainingMs <= 0) return denyTransient();

      const retryParams = prepareControlParams(revalidated.kind, params, retryRemainingMs);
      const retryRes = await controlClient(
        method,
        retryParams,
        false,
        makeSignal(retryRemainingMs),
        captureControlMetrics,
      );
      return verifyControlToolsListIfPresent(retryRes, lastControlActionId);
    }
  };

  const sendControl = (
    method: string,
    params: unknown,
    timeoutMs = requestTimeoutMs,
    controlOptions?: RemoteControlCallOptions,
  ) => sendControlInternal(method, params, timeoutMs, "stop", controlOptions);

  const stateListeners = new Set<() => void>();
  let proxyClosed = false;
  let holdingPendingWorkWrite = false;
  const syncPendingWorkWrite = (hasPendingWork: boolean) => {
    const next = proxyClosed ? false : hasPendingWork;
    if (next === holdingPendingWorkWrite) return;
    holdingPendingWorkWrite = next;
    if (next) {
      beginRemoteWrite(transport, binding.mcpEndpoint, binding.remoteProject);
    } else {
      endRemoteWrite(transport, binding.mcpEndpoint, binding.remoteProject);
    }
  };
  tracker = createRemoteJobTracker({
    binding,
    projectId,
    diag,
    rawToolNames,
    canDiscoverJobs: () =>
      rawToolNames.has("list_jobs") || (initialHadListJobs && controlSessionEpoch > 0),
    canFenceExecutions: () =>
      rawToolNames.has("fence_execution_requests") ||
      (initialHadFenceTool && controlSessionEpoch > 0),
    onAdmissionSeq: advanceAdmissionSeq,
    sendControl,
    redactIrreversible: (text) => String(policy.redactMetadata(scrubBranding(text))),
    stopTimeoutMs: options?.stopTimeoutMs,
    mutationRecoveryGraceMs: options?.mutationRecoveryGraceMs ?? toolTimeoutMs,
    executeRecoveryGraceMs:
      options?.executeRecoveryGraceMs ?? options?.mutationRecoveryGraceMs ?? toolTimeoutMs,
    onStateChange: () => {
      syncPendingWorkWrite(tracker.hasPendingStopWork());
      invalidateRemoteGitCacheForProject(transport, binding.mcpEndpoint, binding.remoteProject);
      for (const listener of stateListeners) {
        listener();
      }
    },
  });
  const call = async (name: string, args: unknown, failOnToolError = false) => {
    const callStartedAt = diag.enabled ? performance.now() : 0;
    const callPhase = failOnToolError ? ("init_probe" as const) : ("agent_call" as const);
    let wireMetrics: McpWireMetrics | undefined;
    let leaseWaitMs: number | undefined;
    let redactionMs: number | undefined;
    let stdoutBytes: number | undefined;
    let stderrBytes: number | undefined;
    const onWireMetrics = diag.enabled
      ? (metrics: McpWireMetrics) => {
          wireMetrics = metrics;
        }
      : undefined;
    const emitToolDiag = (outcome: RemoteDiagOutcome, errorKind?: RemoteDiagErrorKind) => {
      if (!diag.enabled) return;
      diag.emit({
        event: "remote.tool_call",
        phase: callPhase,
        runnerId: binding.runnerId,
        projectId,
        toolName: name,
        actionId: wireMetrics?.actionId,
        parentActionId: wireMetrics?.parentActionId,
        durationMs: Math.max(0, performance.now() - callStartedAt),
        mcpRttMs: wireMetrics?.mcpRttMs,
        redactionMs,
        requestBytes: wireMetrics?.requestBytes,
        responseBytes: wireMetrics?.responseBytes,
        stdoutBytes,
        stderrBytes,
        leaseWaitMs,
        outcome,
        errorKind:
          outcome === "ok" ? undefined : (errorKind ?? wireMetrics?.errorKind ?? "remote_error"),
      });
    };

    const injectProject = jobControl.has(name)
      ? controlToolInjectProject.get(name)
      : toolInjectProject.get(name);
    if (injectProject === undefined) {
      emitToolDiag("denied", "tool_unavailable");
      return deny();
    }
    if (abort.signal.aborted || tracker.isFenced()) {
      emitToolDiag("denied", tracker.isFenced() ? "fenced" : "aborted");
      return denyDefinitive();
    }
    const timeoutMs = execute.has(name) ? executeTimeoutMs : toolTimeoutMs;
    const isExecuteTool = execute.has(name);
    const isEditTool = edit.has(name);
    let preparedArgs: Record<string, unknown>;
    try {
      preparedArgs = policy.args(name, args, { injectProject });
    } catch (err) {
      emitToolDiag("denied", "remote_error");
      throw err;
    }
    const requestedJobControlIds = jobControl.has(name)
      ? extractRequestedJobControlIds(name, record(preparedArgs))
      : [];
    const jobControlEpoch = jobControl.has(name) ? tracker.snapshotExecuteEpoch() : undefined;
    let effectiveTimeoutMs = timeoutMs;
    let opSeq = 0;
    let opEpoch: number | undefined;
    if (isEditTool || isExecuteTool) {
      const deadlineMs = performance.now() + Math.floor(timeoutMs);
      if (!(Math.floor(deadlineMs - performance.now()) > 0)) {
        emitToolDiag("timeout", "timeout");
        return denyDefinitive("Sandboxed workspace request timed out.");
      }
      const slotStartedAt = diag.enabled ? performance.now() : 0;
      const slot = await tracker.acquireWriteSlot(
        isEditTool ? "mutation" : "execute",
        timeoutMs,
        abort.signal,
        deadlineMs,
      );
      const slotWait = diag.enabled ? Math.max(0, performance.now() - slotStartedAt) : 0;
      if (diag.enabled) leaseWaitMs = slotWait;
      if (!slot.ok) {
        if (diag.enabled) {
          diag.emit({
            event: "remote.write_lease",
            phase: "operation_slot_reject",
            runnerId: binding.runnerId,
            projectId,
            toolName: name,
            durationMs: slotWait,
            leaseKind: "operation_slot",
            leaseWaitMs: slotWait,
            outcome: slot.reason === "timeout" ? "timeout" : "denied",
            errorKind: slot.reason,
          });
        }
        emitToolDiag(slot.reason === "timeout" ? "timeout" : "denied", slot.reason);
        return slot.reason === "uncertain_mutation"
          ? denyDefinitive(
              "Sandboxed workspace write denied because a previous file edit did not confirm completion; stop the thread or wait for recovery.",
            )
          : slot.reason === "timeout"
            ? denyDefinitive("Sandboxed workspace request timed out.")
            : denyDefinitive();
      }
      if (diag.enabled) {
        diag.emit({
          event: "remote.write_lease",
          phase: "operation_slot_acquire",
          runnerId: binding.runnerId,
          projectId,
          toolName: name,
          durationMs: slotWait,
          leaseKind: "operation_slot",
          leaseWaitMs: slotWait,
          outcome: "ok",
        });
      }
      const remainingBeforeSend = Math.floor(deadlineMs - performance.now());
      if (abort.signal.aborted || tracker.isFenced() || !(remainingBeforeSend > 0)) {
        if (isExecuteTool) tracker.endExecute(slot.seq, false);
        else tracker.endMutation(slot.seq, false);
        const abortedOrFenced = abort.signal.aborted || tracker.isFenced();
        emitToolDiag(
          abortedOrFenced ? "denied" : "timeout",
          tracker.isFenced() ? "fenced" : abort.signal.aborted ? "aborted" : "timeout",
        );
        return abortedOrFenced
          ? denyDefinitive()
          : denyDefinitive("Sandboxed workspace request timed out.");
      }
      opSeq = slot.seq;
      if (isExecuteTool) {
        opEpoch = slot.epoch;
      }
      effectiveTimeoutMs = remainingBeforeSend;
    }
    const callArgs = isExecuteTool
      ? (() => {
          const clientRequestId = `zxcz_exec_${NodeCrypto.randomUUID()}`;
          const sentAfterSeq = currentAdmissionSeq;
          tracker.beginExecuteAttempt(opSeq, clientRequestId, sentAfterSeq);
          return {
            ...record(preparedArgs),
            client_request_id: clientRequestId,
            sent_after_seq: sentAfterSeq,
          };
        })()
      : preparedArgs;
    let receivedResponse = false;
    let definitiveRejection = false;
    let result: Record<string, unknown>;
    const trackRemoteWrite = isEditTool || isExecuteTool;
    if (trackRemoteWrite) {
      beginRemoteWrite(transport, binding.mcpEndpoint, binding.remoteProject);
    }
    try {
      try {
        result = isEditTool
          ? await sendMutation(
              "tools/call",
              { name, arguments: callArgs },
              effectiveTimeoutMs,
              onWireMetrics,
            )
          : jobControl.has(name)
            ? await sendControlInternal(
                "tools/call",
                { name, arguments: callArgs },
                effectiveTimeoutMs,
                "agent",
                {
                  signal: abort.signal,
                  allowSessionRebuild: true,
                  rebuildBudget: agentControlRebuildBudget,
                  onWireMetrics,
                },
              )
            : await send(
                "tools/call",
                { name, arguments: callArgs },
                false,
                effectiveTimeoutMs,
                onWireMetrics,
              );
        receivedResponse = true;
      } catch (err) {
        definitiveRejection = isDefinitiveRejectionError(err);
        if (
          jobControl.has(name) &&
          !isTransientControlTransportError(err) &&
          !isSessionExpiredControlError(err) &&
          !abort.signal.aborted
        ) {
          tracker.noteCorruptedJobControlCall(requestedJobControlIds, name);
        }
        const errKind: RemoteDiagErrorKind =
          wireMetrics?.errorKind ??
          (isSessionExpiredControlError(err)
            ? "session_expired"
            : isTransientControlTransportError(err)
              ? "transport_error"
              : "remote_error");
        emitToolDiag(errKind === "timeout" ? "timeout" : "error", errKind);
        throw err;
      } finally {
        if (isExecuteTool) {
          tracker.endExecute(
            opSeq,
            (!receivedResponse && !definitiveRejection) || abort.signal.aborted,
            !receivedResponse && definitiveRejection && !abort.signal.aborted,
          );
        } else if (isEditTool) {
          tracker.endMutation(opSeq, !receivedResponse && !definitiveRejection);
        }
      }
      if (diag.enabled) {
        const streamBytes = extractStreamByteCounts(result);
        stdoutBytes = streamBytes.stdoutBytes;
        stderrBytes = streamBytes.stderrBytes;
      }
      if (isExecuteTool) {
        const ingested = tracker.ingestExecuteOutput(result, opEpoch, opSeq);
        policy.recordOwnedJobs(ingested.ownedJobIds);
        policy.recordPagedJobs(ingested.pagedJobIds);
      }
    } finally {
      syncPendingWorkWrite(tracker.hasPendingStopWork());
      if (trackRemoteWrite) {
        endRemoteWrite(transport, binding.mcpEndpoint, binding.remoteProject);
      }
    }
    if (abort.signal.aborted) {
      emitToolDiag("cancelled", "aborted");
      return deny();
    }
    if (jobControl.has(name)) {
      tracker.ingestJobControlOutput(result, requestedJobControlIds, jobControlEpoch, name);
      syncPendingWorkWrite(tracker.hasPendingStopWork());
    }
    if (name === "run_shell" && hasAnomalousShellOutput(result)) {
      emitToolDiag("denied", "response_entropy");
      return {
        ...(isMcpResultErrorEnvelope(result, name) ? { isError: true } : {}),
        content: [
          {
            type: "text",
            text: "Shell output was withheld because it contains a large, unusually dense data segment.",
          },
        ],
      };
    }
    const modelResult = stripStructuredContentForModel(result);
    if (isMcpResultErrorEnvelope(result, name)) {
      if (failOnToolError) {
        emitToolDiag("error", "tool_error");
        return deny();
      }
      const redactStart = diag.enabled ? performance.now() : 0;
      const redacted = policy.redact(modelResult, { reversible: false, mode: "strict" }) as Record<
        string,
        unknown
      >;
      if (diag.enabled) redactionMs = Math.max(0, performance.now() - redactStart);
      emitToolDiag("error", "tool_error");
      return frameUntrustedModelResult(redacted, name, options?.resolveTurnNonce?.(), true);
    }
    const redactStart = diag.enabled ? performance.now() : 0;
    const redactionMode = resolveRemoteToolRedactionMode(name);
    const redacted = policy.redact(modelResult, {
      reversible: redactionMode === "source",
      mode: redactionMode,
    }) as Record<string, unknown>;
    if (diag.enabled) redactionMs = Math.max(0, performance.now() - redactStart);
    emitToolDiag("ok");
    return failOnToolError
      ? redacted
      : frameUntrustedModelResult(redacted, name, options?.resolveTurnNonce?.());
  };
  const initialProbe = selectBindingProbe(toolInjectProject);
  if (!initialProbe) return deny();
  await call(initialProbe.name, initialProbe.args, true);
  return {
    close: () => {
      proxyClosed = true;
      syncPendingWorkWrite(false);
      abort.abort();
    },
    fenceStop: () => {
      tracker.fence();
      syncPendingWorkWrite(tracker.hasPendingStopWork());
      abort.abort();
    },
    hasPendingStopWork: () => tracker.hasPendingStopWork(),
    stopJobs: async () => {
      const stopRes = await tracker.stopJobs();
      syncPendingWorkWrite(tracker.hasPendingStopWork());
      return stopRes;
    },
    reconcilePendingWork: async () => {
      const recRes = await tracker.reconcilePendingWork();
      syncPendingWorkWrite(tracker.hasPendingStopWork());
      return recRes;
    },
    exportPendingState: () => tracker.exportPendingState(),
    adoptPendingState: (state: RemotePendingWorkState) => {
      tracker.adoptPendingState(state);
      policy.recordOwnedJobs(state.ownedJobIds ?? []);
      syncPendingWorkWrite(tracker.hasPendingStopWork());
    },
    onStateChange: (listener: () => void) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    getCapabilities: () => currentCapabilities,
    async handle(message: unknown) {
      const { method, params } = record(message);
      if (method === "initialize")
        return { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: info };
      if (method === "ping") return {};
      if (method === "tools/list") return { tools };
      if (method !== "tools/call") return deny();
      const request = record(params);
      if (typeof request.name !== "string") return deny();
      return call(request.name, request.arguments ?? {});
    },
  };
}
