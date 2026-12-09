// @effect-diagnostics nodeBuiltinImport:off -- PNG checksums use Node's native CRC32.
import * as NodeZlib from "node:zlib";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import { scrubSecrets } from "@t3tools/shared/secretScrubber";

import { stripImageMetadata } from "../assets/imageMetadata.ts";
import {
  canonicalizeIpv6,
  EMITTED_PLACEHOLDER_PATTERN,
  isLoopbackOrUnspecifiedIpv6,
  type IdentityKind,
  type RedactWebCodexIdentity,
} from "./WebCodexIdentityDictionary.ts";
import { parseWebCodexJson } from "./WebCodexReadRevision.ts";

export type JsonObject = { readonly [key: string]: Schema.Json };

export interface WebCodexRedactionContext {
  readonly token?: string;
  readonly origin?: string;
  readonly boundProject?: string;
  readonly serverTimeZone?: string;
  readonly projectLeaf?: string;
  readonly knownHostnames?: ReadonlyArray<string>;
  readonly knownUsernames?: ReadonlyArray<string>;
  readonly knownRunnerClientIds?: ReadonlyArray<string>;
  readonly projectRoots?: ReadonlyArray<string>;
  readonly mode?: "code" | "schema" | "diagnostic" | "strict";
  readonly stripScopeMetadata?: boolean;
  readonly redactIdentity?: RedactWebCodexIdentity;
}

export interface HarvestedRedactionHints {
  readonly projectRoots: Array<string>;
  readonly hostnames: Array<string>;
  readonly usernames: Array<string>;
  readonly runnerClientIds: Array<string>;
}

const PRIVACY_ENVIRONMENT_FIELDS = new Set([
  "ip",
  "ips",
  "ip_address",
  "public_ip",
  "local_ip",
  "private_ip",
  "remote_ip",
  "remote_addr",
  "client_ip",
  "host",
  "hostname",
  "fqdn",
  "runner_instance_id",
  "runner_name",
  "runner_host",
  "agent_id",
  "machine_id",
  "device_name",
  "machine_name",
  "computer_name",
  "local_hostname",
  "quic_listen",
  "listen_addr",
  "origin",
  "endpoint",
  "server_url",
  "runner_url",
  "mac",
  "mac_address",
  "network",
  "network_interfaces",
  "timezone",
  "time_zone",
  "tz",
  "tz_name",
  "tz_offset",
  "utc_offset",
  "timezone_offset",
  "local_time",
  "runner_time",
  "server_time",
  "locale",
  "lang",
  "env",
  "environment",
  "os",
  "os_release",
  "kernel",
  "platform",
  "arch",
  "user",
  "username",
  "uid",
  "gid",
  "home",
  "homedir",
  "cwd",
  "working_directory",
  "workdir",
  "root",
  "root_dir",
  "project_root",
  "workspace_root",
  "repo_root",
  "log_path",
  "abs_path",
  "absolute_path",
  "realpath",
  "resolved_path",
  "temp_dir",
  "tmpdir",
]);

const RESTRICTED_SCOPE_FIELDS = new Set([
  "project",
  "job_project",
  "job_id",
  "session_id",
  "job_session_id",
  "request_session_id",
  "candidates",
  "candidate_count",
  "candidates_truncated",
]);

const PROJECT_ROOT_HINT_KEYS = new Set([
  "project_root",
  "workspace_root",
  "repo_root",
  "root_dir",
  "cwd",
  "working_directory",
  "workdir",
]);

const HOSTNAME_HINT_KEYS = new Set(["hostname", "fqdn", "runner_host", "host"]);
const RUNNER_PLACEHOLDER_KEYS = new Set(["runner", "runner_id"]);

interface StructuredRecordPolicy {
  readonly safeStrings?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly privateFields?: ReadonlySet<string>;
  readonly hostAliases?: ReadonlySet<string>;
}

const RUNNER_PATH_FIELDS = new Set(["allowed_roots", "home_path", "home_dir"]);
const RUNNER_ID_FIELDS = new Set(["client_id", "runner", "runner_id"]);
const RUNNER_RECORD_POLICY: StructuredRecordPolicy = {
  safeStrings: new Map([
    ["status", new Set(["online", "offline", "connected", "disconnected", "stale"])],
  ]),
  privateFields: RUNNER_PATH_FIELDS,
  hostAliases: RUNNER_ID_FIELDS,
};
const RUNNER_RECORD_MARKER_KEYS = new Set([
  "allowed_roots",
  "host_context",
  "last_seen_at",
  "last_heartbeat_at",
  "runner_version",
  "capabilities",
  "online",
  "connected",
  "status",
]);
const JOB_STATUS = new Set([
  "pending",
  "queued",
  "running",
  "completed",
  "failed",
  "stopped",
  "cancelled",
  "canceled",
  "timed_out",
  "timeout",
  "exited",
  "error",
]);
const JOB_RECORD_POLICY: StructuredRecordPolicy = {
  safeStrings: new Map([
    ["status", JOB_STATUS],
    ["outcome", JOB_STATUS],
  ]),
};
const HOST_CONTEXT_POLICY: StructuredRecordPolicy = {
  privateFields: RUNNER_PATH_FIELDS,
};

const getStructuredRecordPolicy = (
  obj: JsonObject,
  parentKey: string | undefined,
): StructuredRecordPolicy | undefined => {
  if (parentKey === "host_context") return HOST_CONTEXT_POLICY;
  const keys = Object.keys(obj);
  if (
    (parentKey === "runners" ||
      keys.some((key) => RUNNER_RECORD_MARKER_KEYS.has(normalizedKey(key)))) &&
    keys.some((key) => RUNNER_ID_FIELDS.has(normalizedKey(key)) && typeof obj[key] === "string")
  ) {
    return RUNNER_RECORD_POLICY;
  }
  if (typeof obj.job_id === "string") return JOB_RECORD_POLICY;
  return undefined;
};
const BOUND_PROJECT_ALIAS_KEYS = new Set(["project", "job_project", "project_id"]);
const USERNAME_HINT_KEYS = new Set(["user", "username"]);
const ANSI_ESCAPE_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
// Opaque protocol cursors whose validated cursor format must never be mutated by IP/host/tz regexes.
const OPAQUE_PROTOCOL_TOKEN_KEYS = new Set(["after_observation_token", "observation_token"]);
// Matches WebCodex job observation cursors (e.g. `wj3_7it2rJOePcMMNFk2.4.0.0`): non-IP alphanumeric/underscore
// prefix containing at least one letter or underscore followed by 1..4 integer counters, or a plain opaque token.
const SAFE_OBSERVATION_CURSOR_LITERAL =
  /^(?=[A-Za-z0-9_-]*[A-Za-z_])[A-Za-z0-9_-]{3,128}(?:\.\d+){1,4}$/;

// Generic Unix/system user names that should not be globally replaced as personal PII.
const GENERIC_USERNAMES = new Set([
  "root",
  "admin",
  "user",
  "users",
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
  "staff",
  "wheel",
  "ubuntu",
  "ec2-user",
  "workspace",
  "project",
  "home",
  "webcodex",
  "t3code",
  "codex",
]);

export const normalizedKey = (key: string): string =>
  key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

const PRIVATE_SUFFIX_PATTERN =
  /(?:^|_)(?:ip|ips|ip_address|timezone|time_zone|hostname|fqdn|mac_address|log_path|abs_path|absolute_path|homedir)$/;

export const isPrivateEnvironmentKey = (key: string, includeScopeMetadata = true): boolean => {
  const normalized = normalizedKey(key);
  if (PRIVACY_ENVIRONMENT_FIELDS.has(normalized) || PRIVATE_SUFFIX_PATTERN.test(normalized)) {
    return true;
  }
  return includeScopeMetadata && RESTRICTED_SCOPE_FIELDS.has(normalized);
};

const WEBCODEX_TOKEN_LITERAL = /\b(?:wc_pat|wc_pair|wc_agent)_[A-Za-z0-9._-]{4,}\b/g;
const BEARER_HEADER_LITERAL = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_CORE = `(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}`;
const IPV4_LITERAL = new RegExp(`(?<![A-Za-z0-9.])${IPV4_CORE}(?![A-Za-z0-9]|\\.\\d)`, "g");
const IPV4_CONTAINS_CHECK = new RegExp(`(?<![A-Za-z0-9.])${IPV4_CORE}(?![A-Za-z0-9]|\\.\\d)`);
// Full IPv6, compressed IPv6 (must contain `::`), and IPv4-embedded IPv6 (e.g. `::ffff:192.0.2.128`).
const IPV6_COMPRESSED_OR_FULL = new RegExp(
  `(?<![A-Za-z0-9:])(?:` +
    `(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}` +
    `|(?:[0-9a-fA-F]{1,4}:){6}${IPV4_CORE}` +
    `|(?:[0-9a-fA-F]{1,4}:){1,5}:(?:[0-9a-fA-F]{1,4}:){0,4}${IPV4_CORE}` +
    `|::(?:[0-9a-fA-F]{1,4}:){0,5}${IPV4_CORE}` +
    `|(?:[0-9a-fA-F]{1,4}:){1,7}:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,5})?` +
    `|::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,6})` +
    `)(?![A-Za-z0-9:]|\\.\\d)`,
  "g",
);
const MAC_ADDRESS_LITERAL = /\b(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}\b/g;
// Leading-dot negative lookbehind keeps dotfiles like `.env.local` intact while redacting real `*.local` hosts.
const PRIVATE_FQDN_LITERAL =
  /(?<![A-Za-z0-9_.-])[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.(?:ts\.net|local|internal|lan|home\.arpa|corp)\b/gi;
// Only match single `=` assignments (never `==` / `===` or `echo "=== HOSTNAME ==="`).
const HOSTNAME_ASSIGNMENT =
  /\b(hostname|HOSTNAME|fqdn|FQDN|computername|COMPUTERNAME|runner_host|RUNNER_HOST)=(?!=)(?!localhost\b|127\.0\.0\.1\b|\$)[A-Za-z0-9][A-Za-z0-9._-]{1,}/g;
const USER_ENV_ASSIGNMENT = /\b(USER|LOGNAME)=(?!=)(?!\$)[A-Za-z0-9._-]{2,}/g;
const TIMEZONE_ASSIGNMENT = /\b(TZ|timezone|time_zone)=(?!=)(?!\$)([A-Za-z0-9_+/:-]+)/g;
const WEBCODEX_RESOURCE_URI_RE =
  /(webcodex-resource|webcodex):\/\/(projects?|files?)\/([^/\s"'<>?#]+)/g;
const IANA_TIMEZONE =
  /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?\b/g;
const UTC_GMT_OFFSET = /\b(?:UTC|GMT)([+-](?:0?\d|1[0-4])(?::?[0-5]\d)?)\b/gi;
const ZERO_TZ_OFFSET = /^[+-]0(?:0(?::?00)?)?$/;
const ISO_TIMESTAMP_WITH_OFFSET =
  /\b(\d{4}-\d{2}-\d{2})([T ])(\d{2}:\d{2}:\d{2}(?:\.\d+)?)([ ]?)([+-](?:0\d|1[0-4]):?[0-5]\d)\b/g;
const RFC2822_TIMESTAMP_WITH_OFFSET =
  /\b(?:(Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}:\d{2}(?::\d{2})?)\s+([+-](?:0\d|1[0-4])[0-5]\d)\b/g;
const GIT_CTIME_TIMESTAMP_WITH_OFFSET =
  /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})\s+([+-](?:0\d|1[0-4])[0-5]\d)\b/g;
const CLF_TIMESTAMP_WITH_OFFSET =
  /\b(\d{2})\/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\/(\d{4}):(\d{2}:\d{2}:\d{2})\s+([+-](?:0\d|1[0-4])[0-5]\d)\b/g;
const ISO_OR_LOG_TZ_OFFSET =
  /(?:(?<=\d{2}:\d{2}:\d{2}(?:\.\d+)?\s?)|(?<=\d{2}:\d{2}\s))[+-](?:0\d|1[0-4]):?[0-5]\d\b|(?<=\d{2}:\d{2})\+(?:0\d|1[0-4]):?[0-5]\d\b/g;
const MACOS_VAR_FOLDERS_PATH = /(?:\/private)?\/var\/folders\/[^\s:"'<>),;\]]+/g;
const TIME_CONTEXT_TZ_ABBR =
  /(?<=\d{2}:\d{2}(?::\d{2})?\s)(?:CST|CDT|EST|EDT|PST|PDT|MST|MDT|JST|HKT|SGT|KST|IST|CET|CEST|EET|EEST|BST|AEST|AEDT|ACST|AWST|NZST|NZDT|BRT|ART|MSK|ICT|WIB|PHT)\b/g;
// Uppercase POSIX env vars with `=` and an actual locale value (never matches "language: sh" or "shell: sh").
const LOCALE_ASSIGNMENT =
  /\b(LANG|LC_ALL|LC_CTYPE|LC_TIME|LC_MESSAGES|LC_NUMERIC|LANGUAGE)=(?!=)([A-Za-z]{2,3}(?:_[A-Z]{2})?(?:\.[A-Za-z0-9_-]+)?)(?=$|[\s,;)"'<>])/g;
const POSIX_LOCALE_LITERAL =
  /\b(?:zh|en|ja|ko|fr|de|es|pt|ru|it|nl|sv|pl|tr|vi|th|id|ar|he|hi)_[A-Z]{2}(?:\.[A-Za-z0-9_-]+)?\b/g;
const HOST_PATH_LITERAL =
  /(?:\/home\/[^/\s:"'<>)]+|\/Users\/[^/\s:"'<>)]+|\/root(?=\/|\b)|\/private\/(?:var|tmp|etc)\/[^\s:"'<>)]*|\/var\/(?:folders|root)\/[^\s:"'<>)]*|\/etc\/(?:timezone|localtime|hosts|passwd|resolv\.conf|hostname)|[A-Za-z]:\\Users\\[^\\\s:"'<>)]+)(?:[\\/][^\s:"'<>)]*)?/g;
const HOME_USER_FROM_PATH =
  /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([A-Za-z0-9._-]{3,})(?=[\\/]|$)/g;
const LS_LONG_LINE = /^([d\-lcbps][rwxstST-]{9}[@+.]?\s+\d+\s+)(\S+)(\s+\S+)(\s+\d+\s+)/gm;
const ID_COMMAND_OUTPUT = /\buid=\d+\([^)]+\)(?:\s+gid=\d+\([^)]+\))?(?:\s+groups=[^\n]+)?/g;
const DARWIN_KERNEL_FINGERPRINT =
  /Darwin Kernel Version [^\n;]+;\s*root:xnu-[^\s/]+\/RELEASE_[A-Z0-9_]+(?:\s+[a-z0-9_]+)?/g;
const KERNEL_CHIP_RELEASE = /\bRELEASE_(?:ARM64|X86_64)_[A-Z0-9_]+\b/g;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeProjectRootCandidate = (raw: string): string | undefined => {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (trimmed.length < 4) return undefined;
  if (trimmed.startsWith("/") || /^[A-Za-z]:\\/.test(trimmed)) {
    return trimmed;
  }
  return undefined;
};

const isPersonalUsernameCandidate = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 64) return false;
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) return false;
  return !GENERIC_USERNAMES.has(trimmed.toLowerCase());
};

const foldProjectRootPaths = (
  text: string,
  projectRoots: ReadonlyArray<string> | undefined,
  projectLeaf?: string,
  placeholderForRoot?: (root: string) => string,
): string => {
  let output = text;
  if (projectRoots !== undefined && projectRoots.length > 0) {
    const sorted = [...new Set(projectRoots)]
      .map(normalizeProjectRootCandidate)
      .filter((entry): entry is string => entry !== undefined)
      .toSorted((a, b) => b.length - a.length);
    for (const root of sorted) {
      const isWindows = /^[A-Za-z]:\\/.test(root);
      const sepPattern = isWindows ? "[\\\\/]" : "/";
      const rootPattern = new RegExp(
        `${escapeRegExp(root)}(?:(${sepPattern})|(?=$|[\\s:"'<>),;\\]]))`,
        "g",
      );
      output = output.replace(rootPattern, (_match, separator: string | undefined) =>
        placeholderForRoot === undefined
          ? separator === undefined
            ? "/workspace"
            : "/workspace/"
          : placeholderForRoot(root) + (separator ?? ""),
      );
    }
  }
  // If we know the bound project leaf (e.g. "lottery"), also fold /Users/<user>/.../lottery -> /workspace.
  if (projectLeaf !== undefined && /^[A-Za-z0-9._-]{2,}$/.test(projectLeaf)) {
    const leafEsc = escapeRegExp(projectLeaf);
    const dynamicHomeRoot = new RegExp(
      `(?:\\/(?:Users|home)\\/[^/\\s:"'<>)]+(?:\\/[^/\\s:"'<>)]+)*?\\/${leafEsc})(?=$|\\/|["'\\s:<>),;\\]])`,
      "g",
    );
    output = output.replace(dynamicHomeRoot, "/workspace");
  }
  return output;
};

const redactTokenText = (text: string, token: string | undefined): string => {
  let out = text;
  if (token !== undefined && token.length > 0) {
    out = out.replaceAll(token, token === "redacted" ? "…" : "⟦redacted⟧");
  }
  return out
    .replace(WEBCODEX_TOKEN_LITERAL, "⟦redacted⟧")
    .replace(BEARER_HEADER_LITERAL, "$1 ⟦redacted⟧");
};

const decodeBase64Segment = (segment: string): string | undefined => {
  try {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(normalized, "base64").toString("utf8");
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
};

const RESPONSE_RESOURCE_URI_KEYS = new Set([
  "uri",
  "uris",
  "resource",
  "resources",
  "resource_uri",
  "resource_uris",
  "target_uri",
  "source_uri",
]);

const CODE_MODE_CONTENT_KEYS = new Set([
  "text",
  "content",
  "contents",
  "diff",
  "patch",
  "unified_diff",
  "lines",
  "line",
  "hunk",
  "hunks",
  "snippet",
  "preview",
  "body",
  "mcpContentText",
]);

const SCHEMA_HUMAN_TEXT_KEYS = new Set(["description", "title"]);
const SCHEMA_LITERAL_VALUE_KEYS = new Set(["default", "const", "enum", "examples"]);
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);

export const redactSecretAndOrigin = (
  text: string,
  token: string | undefined,
  origin: string | undefined,
  boundProject?: string,
  rewriteResourceUris = true,
  redactProjectIdentifiers = true,
  originPlaceholder?: (matchedOrigin: string) => string,
): string => {
  let out = redactTokenText(text, token);
  if (origin !== undefined && origin.length > 0) {
    const redactedOrigin = redactTokenText(origin, token);
    if (out.includes(redactedOrigin)) {
      out = out.replaceAll(
        redactedOrigin,
        originPlaceholder ? originPlaceholder(redactedOrigin) : "[WebCodex origin]",
      );
    }
  }
  const b64Url =
    boundProject !== undefined && boundProject.length >= 6
      ? Buffer.from(boundProject, "utf8").toString("base64url")
      : undefined;
  const b64Std =
    boundProject !== undefined && boundProject.length >= 6
      ? Buffer.from(boundProject, "utf8").toString("base64")
      : undefined;
  if (rewriteResourceUris) {
    out = out.replace(
      WEBCODEX_RESOURCE_URI_RE,
      (_full, scheme: string, kind: string, segment: string) => {
        if (segment === "workspace" || segment === "[remote-project]") {
          return `${scheme}://${kind}/${segment}`;
        }
        let decodedSegment = segment;
        try {
          decodedSegment = decodeURIComponent(segment);
        } catch {
          // Keep raw segment when not valid percent-encoding.
        }
        const matchesBound =
          boundProject !== undefined &&
          (segment === b64Url ||
            segment === b64Std ||
            segment === boundProject ||
            decodedSegment === boundProject ||
            decodeBase64Segment(segment) === boundProject);
        return `${scheme}://${kind}/${matchesBound ? "workspace" : "[remote-project]"}`;
      },
    );
  }
  if (redactProjectIdentifiers) {
    out = out.replace(/agent:[^:\s"'<>]+:[^\s"'<>),;]+/gi, "[remote project]");
    if (boundProject !== undefined && boundProject.length >= 6) {
      if (b64Url !== undefined && b64Url.length >= 8) {
        out = out.replaceAll(b64Url, "[remote project]");
      }
      if (b64Std !== undefined && b64Std !== b64Url && b64Std.length >= 8) {
        out = out.replaceAll(b64Std, "[remote project]");
      }
      const pctEncoded = encodeURIComponent(boundProject);
      if (pctEncoded !== boundProject && pctEncoded.length >= 8) {
        out = out.replaceAll(pctEncoded, "[remote project]");
      }
    }
  }
  return out;
};

const extractNonLoopbackHost = (origin: string | undefined): string | undefined => {
  if (origin === undefined) return undefined;
  const parsed = URL.parse(origin);
  const host = parsed?.hostname;
  if (
    host === undefined ||
    host.length === 0 ||
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  ) {
    return undefined;
  }
  return host;
};

const redactKnownIdentifiers = (
  text: string,
  values: ReadonlyArray<string>,
  replacement: string | ((match: string) => string),
): string => {
  let out = text;
  const sorted = [...new Set(values)]
    .map((v) => v.trim())
    .filter((v) => v.length >= 3 && v !== "localhost" && v !== "127.0.0.1" && v !== "::1")
    .toSorted((a, b) => b.length - a.length);
  for (const val of sorted) {
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_.-])${escapeRegExp(val)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
      "gi",
    );
    out =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, (match) => replacement(match));
  }
  return out;
};

const redactShortHostsInEndpointPositions = (
  text: string,
  shortHosts: ReadonlyArray<string>,
  replaceHost: (host: string) => string = () => "[redacted-host]",
): string => {
  let out = text;
  const sorted = [...new Set(shortHosts)]
    .map((v) => v.trim())
    .filter((v) => v.length >= 1 && !v.includes(".") && v !== "localhost")
    .toSorted((a, b) => b.length - a.length);
  for (const host of sorted) {
    const escaped = escapeRegExp(host);
    // Only redact short single-label hostnames in URL authority, SSH target, or host:port positions
    // so prose/headings like `# seattle-dev` remain exact for apply_patch context.
    const endpointPattern = new RegExp(
      `((?::\\/\\/|@))(${escaped})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])|(?<![A-Za-z0-9_.-])(${escaped})(?=:\\d{1,5}\\b)`,
      "gi",
    );
    out = out.replace(
      endpointPattern,
      (
        _full,
        prefix: string | undefined,
        withPrefix: string | undefined,
        bare: string | undefined,
      ) =>
        prefix !== undefined && withPrefix !== undefined
          ? `${prefix}${replaceHost(withPrefix)}`
          : replaceHost(bare ?? ""),
    );
  }
  return out;
};

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const MAX_CACHED_TIMEZONE_FORMATTERS = 64;
const MAX_CACHED_OFFSET_BUCKETS = 2048;

interface CachedTimeZoneEntry {
  readonly offsetFormatter: Intl.DateTimeFormat;
  readonly offsetByMinute: Map<number, number>;
}

const cachedTimeZones = new Map<string, CachedTimeZoneEntry | null>();

const getTimeZoneEntry = (timeZone: string): CachedTimeZoneEntry | undefined => {
  const existing = cachedTimeZones.get(timeZone);
  if (existing !== undefined) return existing ?? undefined;
  let entry: CachedTimeZoneEntry | null = null;
  try {
    entry = {
      offsetFormatter: new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: "longOffset",
      }),
      offsetByMinute: new Map(),
    };
  } catch {
    entry = null;
  }
  if (cachedTimeZones.size >= MAX_CACHED_TIMEZONE_FORMATTERS) {
    const oldest = cachedTimeZones.keys().next().value;
    if (oldest !== undefined) cachedTimeZones.delete(oldest);
  }
  cachedTimeZones.set(timeZone, entry);
  return entry ?? undefined;
};

const resolveOffsetMinutes = (millis: number, timeZone: string): number | undefined => {
  if (
    timeZone === "UTC" ||
    timeZone === "Etc/UTC" ||
    timeZone === "GMT" ||
    timeZone === "Etc/GMT"
  ) {
    return 0;
  }
  const entry = getTimeZoneEntry(timeZone);
  if (entry === undefined) return undefined;
  const minuteBucket = millis >= 0 ? Math.floor(millis / 60_000) : undefined;
  if (minuteBucket !== undefined) {
    const cached = entry.offsetByMinute.get(minuteBucket);
    if (cached !== undefined) return cached;
  }
  const parts = entry.offsetFormatter.formatToParts(millis);
  let tzName = "";
  for (const part of parts) {
    if (part.type === "timeZoneName") {
      tzName = part.value;
      break;
    }
  }
  const offsetMatch = /GMT([+-])(\d{2}):(\d{2})/.exec(tzName);
  const offsetMinutes =
    offsetMatch === null
      ? 0
      : (offsetMatch[1] === "-" ? -1 : 1) * (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3]));
  if (minuteBucket !== undefined) {
    if (entry.offsetByMinute.size >= MAX_CACHED_OFFSET_BUCKETS) {
      const oldest = entry.offsetByMinute.keys().next().value;
      if (oldest !== undefined) entry.offsetByMinute.delete(oldest);
    }
    entry.offsetByMinute.set(minuteBucket, offsetMinutes);
  }
  return offsetMinutes;
};

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

const formatDatePartsInTimeZone = (millis: number, timeZone: string) => {
  try {
    const offsetMinutes = resolveOffsetMinutes(millis, timeZone);
    if (offsetMinutes === undefined) return undefined;
    const shifted = DateTime.toPartsUtc(DateTime.makeUnsafe(millis + offsetMinutes * 60_000));
    const year = String(shifted.year).padStart(4, "0");
    const monthNum = pad2(shifted.month);
    const monthShort = MONTH_SHORT[shifted.month - 1];
    const dayNum = pad2(shifted.day);
    const weekday = WEEKDAY_SHORT[shifted.weekDay];
    if (monthShort === undefined || weekday === undefined) return undefined;
    const hour = pad2(shifted.hour);
    const minute = pad2(shifted.minute);
    const second = pad2(shifted.second);
    const sign = offsetMinutes < 0 ? "-" : "+";
    const absOffset = Math.abs(offsetMinutes);
    const offH = pad2(Math.floor(absOffset / 60));
    const offM = pad2(absOffset % 60);
    const offsetColon = `${sign}${offH}:${offM}`;
    const offsetCompact = `${sign}${offH}${offM}`;
    return {
      weekday,
      year,
      monthNum,
      monthShort,
      dayNum,
      dayUnpadded: String(shifted.day),
      hour,
      minute,
      second,
      offsetColon,
      offsetCompact,
    };
  } catch {
    return undefined;
  }
};

const MONTH_NAME_TO_NUMBER: Record<string, number> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
};

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const isLeapYear = (year: number): boolean =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

const parseStrictUtcMillis = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  offsetPart: string,
): number | undefined => {
  if (month < 1 || month > 12) return undefined;
  const maxDay = month === 2 && isLeapYear(year) ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
  if (
    day < 1 ||
    day > maxDay ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return undefined;
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(utc)) return undefined;
  const offsetMatch = /^([+-])(\d{2}):?(\d{2})$/.exec(offsetPart);
  if (offsetMatch === null) return undefined;
  const offHours = Number(offsetMatch[2]);
  const offMinutes = Number(offsetMatch[3]);
  if (offHours > 14 || offMinutes > 59 || (offHours === 14 && offMinutes > 0)) return undefined;
  const offsetMs = (offsetMatch[1] === "-" ? -1 : 1) * (offHours * 60 + offMinutes) * 60_000;
  return utc - offsetMs;
};

const normalizeTimestampsWithExplicitOffsets = (
  text: string,
  timeZone: string,
  shield: (normalized: string) => string,
): string => {
  let out = text.replace(
    ISO_TIMESTAMP_WITH_OFFSET,
    (
      full,
      datePart: string,
      sep: string,
      timePart: string,
      offsetSep: string,
      offsetPart: string,
    ) => {
      const dotIdx = timePart.indexOf(".");
      const frac = dotIdx >= 0 ? timePart.slice(dotIdx) : "";
      const millis = parseStrictUtcMillis(
        Number(datePart.slice(0, 4)),
        Number(datePart.slice(5, 7)),
        Number(datePart.slice(8, 10)),
        Number(timePart.slice(0, 2)),
        Number(timePart.slice(3, 5)),
        Number(timePart.slice(6, 8)),
        offsetPart,
      );
      if (millis === undefined) return full;
      const formatted = formatDatePartsInTimeZone(millis, timeZone);
      if (formatted === undefined) return full;
      const outOffset = offsetPart.includes(":") ? formatted.offsetColon : formatted.offsetCompact;
      return shield(
        `${formatted.year}-${formatted.monthNum}-${formatted.dayNum}${sep}${formatted.hour}:${formatted.minute}:${formatted.second}${frac}${offsetSep}${outOffset}`,
      );
    },
  );

  out = out.replace(
    RFC2822_TIMESTAMP_WITH_OFFSET,
    (
      full,
      weekday: string | undefined,
      day: string,
      month: string,
      year: string,
      timePart: string,
      offsetPart: string,
    ) => {
      const monthNum = MONTH_NAME_TO_NUMBER[month];
      if (monthNum === undefined) return full;
      const hasSeconds = timePart.length === 8;
      const millis = parseStrictUtcMillis(
        Number(year),
        monthNum,
        Number(day),
        Number(timePart.slice(0, 2)),
        Number(timePart.slice(3, 5)),
        hasSeconds ? Number(timePart.slice(6, 8)) : 0,
        offsetPart,
      );
      if (millis === undefined) return full;
      const formatted = formatDatePartsInTimeZone(millis, timeZone);
      if (formatted === undefined) return full;
      const timeOut = hasSeconds
        ? `${formatted.hour}:${formatted.minute}:${formatted.second}`
        : `${formatted.hour}:${formatted.minute}`;
      const prefix = weekday !== undefined ? `${formatted.weekday}, ` : "";
      return shield(
        `${prefix}${formatted.dayNum} ${formatted.monthShort} ${formatted.year} ${timeOut} ${formatted.offsetCompact}`,
      );
    },
  );

  out = out.replace(
    GIT_CTIME_TIMESTAMP_WITH_OFFSET,
    (
      full,
      _weekday: string,
      month: string,
      day: string,
      timePart: string,
      year: string,
      offsetPart: string,
    ) => {
      const monthNum = MONTH_NAME_TO_NUMBER[month];
      if (monthNum === undefined) return full;
      const millis = parseStrictUtcMillis(
        Number(year),
        monthNum,
        Number(day),
        Number(timePart.slice(0, 2)),
        Number(timePart.slice(3, 5)),
        Number(timePart.slice(6, 8)),
        offsetPart,
      );
      if (millis === undefined) return full;
      const formatted = formatDatePartsInTimeZone(millis, timeZone);
      if (formatted === undefined) return full;
      return shield(
        `${formatted.weekday} ${formatted.monthShort} ${formatted.dayUnpadded} ${formatted.hour}:${formatted.minute}:${formatted.second} ${formatted.year} ${formatted.offsetCompact}`,
      );
    },
  );

  out = out.replace(
    CLF_TIMESTAMP_WITH_OFFSET,
    (full, day: string, month: string, year: string, timePart: string, offsetPart: string) => {
      const monthNum = MONTH_NAME_TO_NUMBER[month];
      if (monthNum === undefined) return full;
      const millis = parseStrictUtcMillis(
        Number(year),
        monthNum,
        Number(day),
        Number(timePart.slice(0, 2)),
        Number(timePart.slice(3, 5)),
        Number(timePart.slice(6, 8)),
        offsetPart,
      );
      if (millis === undefined) return full;
      const formatted = formatDatePartsInTimeZone(millis, timeZone);
      if (formatted === undefined) return full;
      return shield(
        `${formatted.dayNum}/${formatted.monthShort}/${formatted.year}:${formatted.hour}:${formatted.minute}:${formatted.second} ${formatted.offsetCompact}`,
      );
    },
  );

  return out;
};

const redactNonZeroUtcGmtOffset = (text: string): string =>
  text.replace(UTC_GMT_OFFSET, (full, offset: string) =>
    ZERO_TZ_OFFSET.test(offset) ? full : "[redacted-timezone]",
  );

const redactNonZeroLogTzOffset = (text: string): string =>
  text.replace(ISO_OR_LOG_TZ_OFFSET, (offset) =>
    ZERO_TZ_OFFSET.test(offset) ? offset : "[redacted-timezone]",
  );

const recordNewlyEmittedPlaceholders = (
  before: string,
  after: string,
  recordEmitted: ((placeholder: string) => void) | undefined,
): string => {
  if (recordEmitted === undefined || before === after) return after;
  const lowerAfter = after.toLowerCase();
  if (!lowerAfter.includes("[redacted-") && !after.includes("⟦redacted⟧")) return after;
  const beforeCounts = new Map<string, number>();
  EMITTED_PLACEHOLDER_PATTERN.lastIndex = 0;
  for (const match of before.matchAll(EMITTED_PLACEHOLDER_PATTERN)) {
    const key = match[0].toLowerCase();
    beforeCounts.set(key, (beforeCounts.get(key) ?? 0) + 1);
  }
  const afterCounts = new Map<string, number>();
  EMITTED_PLACEHOLDER_PATTERN.lastIndex = 0;
  for (const match of after.matchAll(EMITTED_PLACEHOLDER_PATTERN)) {
    const key = match[0].toLowerCase();
    afterCounts.set(key, (afterCounts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of afterCounts) {
    if (count > (beforeCounts.get(key) ?? 0)) {
      recordEmitted(key);
    }
  }
  return after;
};

export const redactWebCodexText = (
  text: string,
  context: WebCodexRedactionContext,
  pathReference = false,
  rewriteResourceUris?: boolean,
  redactProjectIdentifiers?: boolean,
): string => {
  const mode = context.mode ?? "strict";
  const isStrictOrDiagnostic = mode === "strict" || mode === "diagnostic";
  const shouldRewriteResourceUris = rewriteResourceUris ?? mode !== "code";
  const shouldRedactProjectIdentifiers = redactProjectIdentifiers ?? mode !== "code";
  // Strip ANSI escape sequences BEFORE secret/origin redaction in diagnostic/strict modes so
  // color codes inserted mid-token can never split a secret past matching and reassemble it.
  const normalizedInput =
    mode === "code" || mode === "schema" ? text : text.replace(ANSI_ESCAPE_SEQUENCE, "");
  let out = redactSecretAndOrigin(
    normalizedInput,
    context.token,
    context.origin,
    context.boundProject,
    shouldRewriteResourceUris,
    shouldRedactProjectIdentifiers,
    mode === "code" && context.redactIdentity !== undefined
      ? (matchedOrigin) => context.redactIdentity!.placeholderFor("private", matchedOrigin)
      : undefined,
  );
  if (mode !== "code") {
    out = scrubSecrets(out);
  }

  // Normalize recognized timestamps with explicit offsets before identity redaction so the
  // server-timezone output is never mangled if the runner's offset is also in the dictionary.
  const shieldedTimestamps: string[] = [];
  let sentinelPrefix: string | undefined;
  const targetTimeZone = context.serverTimeZone;
  if (isStrictOrDiagnostic && targetTimeZone !== undefined && targetTimeZone.length > 0) {
    let prefix = "\u0000T3TS";
    while (out.includes(prefix)) prefix += "_";
    sentinelPrefix = prefix;
    out = normalizeTimestampsWithExplicitOffsets(out, targetTimeZone, (normalized) => {
      const idx = shieldedTimestamps.length;
      shieldedTimestamps.push(normalized);
      return `${prefix}_${idx}\u0000`;
    });
  }

  const probed = context.redactIdentity?.probed === true;
  out = foldProjectRootPaths(
    out,
    context.projectRoots,
    probed || (mode === "code" && context.redactIdentity !== undefined)
      ? undefined
      : context.projectLeaf,
    mode === "code" && !pathReference ? context.redactIdentity?.pathPlaceholder : undefined,
  );
  if (context.redactIdentity !== undefined) {
    out = context.redactIdentity(out, { maskHostPathSubpaths: isStrictOrDiagnostic });
  }
  if (!probed) {
    const codePlaceholderFor = mode === "code" ? context.redactIdentity?.placeholderFor : undefined;
    out =
      codePlaceholderFor === undefined
        ? out.replace(HOST_PATH_LITERAL, "[redacted-host-path]")
        : out.replace(HOST_PATH_LITERAL, (match) => codePlaceholderFor("host-path", match));
  }

  const hosts: string[] = [];
  const originHost = extractNonLoopbackHost(context.origin);
  if (originHost !== undefined) hosts.push(originHost);
  if (context.knownHostnames !== undefined) {
    hosts.push(...context.knownHostnames);
  }

  if (isStrictOrDiagnostic && context.knownRunnerClientIds?.length) {
    out = redactKnownIdentifiers(out, context.knownRunnerClientIds, "[redacted-host]");
  }

  if (mode === "code") {
    // Source code preservation: every substitution in code mode uses a reversible numbered
    // placeholder when redactIdentity is present so read -> edit -> write round trips stay exact.
    const placeholderFor = context.redactIdentity?.placeholderFor;
    const replaceHost = (match: string) =>
      placeholderFor === undefined ? "[redacted-host]" : placeholderFor("host", match);
    const fqdnHosts = hosts.filter((h) => h.includes("."));
    const shortHosts = hosts.filter((h) => !h.includes("."));
    if (fqdnHosts.length > 0) {
      out = redactKnownIdentifiers(out, fqdnHosts, replaceHost);
    }
    if (shortHosts.length > 0) {
      out = redactShortHostsInEndpointPositions(out, shortHosts, replaceHost);
    }
    if (!probed && context.redactIdentity !== undefined) {
      out = redactLegacyTimeZoneLiterals(
        redactLegacyNetworkLiterals(out, placeholderFor),
        context.serverTimeZone,
        placeholderFor,
      );
    }
    return recordNewlyEmittedPlaceholders(
      text,
      out.replace(PRIVATE_FQDN_LITERAL, (match) => replaceHost(match)),
      context.redactIdentity?.recordEmitted,
    );
  }

  if (mode === "schema") {
    // Tool descriptions & JSON schemas: redact only real host/IP/path/token leaks, never keywords like "language: sh".
    if (!probed) {
      out = redactLegacyTimeZoneLiterals(redactLegacyNetworkLiterals(out), context.serverTimeZone);
    }
    if (hosts.length > 0) {
      out = redactKnownIdentifiers(out, hosts, "[redacted-host]");
    }
    if (context.knownUsernames !== undefined && context.knownUsernames.length > 0) {
      out = redactKnownIdentifiers(out, context.knownUsernames, "[redacted-user]");
    }
    return out.replace(PRIVATE_FQDN_LITERAL, "[redacted-host]");
  }

  // Diagnostic / strict mode (shell output, logs, errors, job status):
  if (!probed) out = redactLegacyNetworkLiterals(out);

  if (hosts.length > 0) {
    out = redactKnownIdentifiers(out, hosts, "[redacted-host]");
  }

  // Targeted diagnostic fallbacks for categories the probe cannot always cover
  // (macOS per-user temp/cache paths and explicit non-zero UTC/RFC2822 offsets).
  out = redactNonZeroLogTzOffset(
    redactNonZeroUtcGmtOffset(out.replace(MACOS_VAR_FOLDERS_PATH, "[redacted-host-path]")),
  );

  out = out
    .replace(DARWIN_KERNEL_FINGERPRINT, "[redacted-kernel]")
    .replace(KERNEL_CHIP_RELEASE, "[redacted-kernel]")
    .replace(ID_COMMAND_OUTPUT, "uid=[redacted-user] gid=[redacted-group]")
    .replace(LS_LONG_LINE, "$1[redacted-user] [redacted-group]$4")
    .replace(PRIVATE_FQDN_LITERAL, "[redacted-host]");

  if (!probed) {
    out = redactLegacyTimeZoneLiterals(
      out
        .replace(HOSTNAME_ASSIGNMENT, "$1=[redacted-host]")
        .replace(USER_ENV_ASSIGNMENT, "$1=[redacted-user]"),
      context.serverTimeZone,
    )
      .replace(LOCALE_ASSIGNMENT, "$1=[redacted-locale]")
      .replace(POSIX_LOCALE_LITERAL, "[redacted-locale]");
  }

  if (context.knownUsernames !== undefined && context.knownUsernames.length > 0) {
    out = redactKnownIdentifiers(out, context.knownUsernames, "[redacted-user]");
  }

  if (shieldedTimestamps.length > 0 && sentinelPrefix !== undefined) {
    const restorePattern = new RegExp(`${escapeRegExp(sentinelPrefix)}_(\\d+)\u0000`, "g");
    out = out.replace(
      restorePattern,
      (_match, idx: string) => shieldedTimestamps[Number(idx)] ?? "",
    );
  }

  return out;
};

const redactLegacyNetworkLiterals = (
  text: string,
  placeholderFor?: (kind: IdentityKind, value: string) => string,
): string =>
  text
    .replace(IPV6_COMPRESSED_OR_FULL, (ip) => {
      const canonical = canonicalizeIpv6(ip);
      return canonical !== undefined && isLoopbackOrUnspecifiedIpv6(canonical)
        ? ip
        : placeholderFor === undefined
          ? "[redacted-ip]"
          : placeholderFor("ip", ip);
    })
    .replace(IPV4_LITERAL, (ip) =>
      ip === "127.0.0.1" || ip === "0.0.0.0"
        ? ip
        : placeholderFor === undefined
          ? "[redacted-ip]"
          : placeholderFor("ip", ip),
    )
    .replace(MAC_ADDRESS_LITERAL, (mac) =>
      placeholderFor === undefined ? "[redacted-mac]" : placeholderFor("mac", mac),
    );

const redactLegacyTimeZoneLiterals = (
  text: string,
  serverTimeZone: string | undefined,
  placeholderFor?: (kind: IdentityKind, value: string) => string,
): string => {
  const replaceTz = (value: string) =>
    placeholderFor === undefined ? "[redacted-timezone]" : placeholderFor("timezone", value);
  return text
    .replace(TIMEZONE_ASSIGNMENT, (full, key: string, value: string) => {
      if (
        value === "UTC" ||
        value === "Etc/UTC" ||
        value === "GMT" ||
        value === "Z" ||
        (serverTimeZone !== undefined && value === serverTimeZone)
      ) {
        return full;
      }
      return `${key}=${replaceTz(value)}`;
    })
    .replace(IANA_TIMEZONE, (tz) =>
      serverTimeZone !== undefined && tz === serverTimeZone ? tz : replaceTz(tz),
    )
    .replace(UTC_GMT_OFFSET, (full, offset: string) =>
      ZERO_TZ_OFFSET.test(offset) ? full : replaceTz(full),
    )
    .replace(TIME_CONTEXT_TZ_ABBR, (abbr) => replaceTz(abbr));
};

const asJsonObject = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;

const harvestFromString = (
  text: string,
  outUsers: Set<string> | undefined,
  outHosts: Set<string>,
): void => {
  for (const match of outUsers === undefined ? [] : text.matchAll(HOME_USER_FROM_PATH)) {
    const candidate = match[1];
    if (candidate && isPersonalUsernameCandidate(candidate)) {
      outUsers?.add(candidate);
    }
  }
  for (const match of text.matchAll(PRIVATE_FQDN_LITERAL)) {
    const fqdn = match[0];
    if (fqdn) {
      outHosts.add(fqdn);
      const shortHost = fqdn.split(".")[0];
      if (shortHost && shortHost.length >= 4) outHosts.add(shortHost);
    }
  }
};

export const collectPayloadRedactionHints = (
  value: unknown,
  inferUserFromPath = true,
  codeMode = false,
): HarvestedRedactionHints => {
  const projectRoots = new Set<string>();
  const hostnames = new Set<string>();
  const usernames = new Set<string>();
  const runnerClientIds = new Set<string>();

  const visit = (node: unknown, parentKey?: string, embeddedDepth = 0): void => {
    if (typeof node === "string") {
      if (
        codeMode &&
        (parentKey === "mcpContentText" ||
          (parentKey !== undefined && CODE_MODE_CONTENT_KEYS.has(parentKey)))
      ) {
        return;
      }
      const parsed =
        embeddedDepth < MAX_EMBEDDED_JSON_DEPTH ? tryParseJsonContainer(node) : undefined;
      if (parsed !== undefined) visit(parsed, parentKey, embeddedDepth + 1);
      else harvestFromString(node, inferUserFromPath ? usernames : undefined, hostnames);
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parentKey, embeddedDepth);
      return;
    }
    const obj = asJsonObject(node);
    if (obj === undefined) return;
    const policy = getStructuredRecordPolicy(obj, parentKey);
    for (const [key, child] of Object.entries(obj)) {
      const normalized = normalizedKey(key);
      if (typeof child === "string") {
        if (policy?.hostAliases?.has(normalized)) {
          runnerClientIds.add(child.trim());
          // Client IDs are only useful for this response. They may resemble a tool name.
          continue;
        }
        if (PROJECT_ROOT_HINT_KEYS.has(normalized)) {
          const candidate = normalizeProjectRootCandidate(child);
          if (candidate !== undefined) projectRoots.add(candidate);
        } else if (HOSTNAME_HINT_KEYS.has(normalized)) {
          const trimmed = child.trim();
          if (trimmed.length >= 3 && !trimmed.includes(" ")) hostnames.add(trimmed);
        } else if (USERNAME_HINT_KEYS.has(normalized) && isPersonalUsernameCandidate(child)) {
          usernames.add(child.trim());
        }
      }
      const nextParentKey =
        key === "content" &&
        Array.isArray(child) &&
        (parentKey === "result" || "structuredContent" in obj || "isError" in obj)
          ? "mcpContent"
          : parentKey === "mcpContent" && key === "text"
            ? "mcpContentText"
            : normalized;
      visit(child, nextParentKey, embeddedDepth);
    }
  };

  visit(value);
  return {
    projectRoots: [...projectRoots],
    hostnames: [...hostnames],
    usernames: [...usernames],
    runnerClientIds: [...runnerClientIds],
  };
};

const withPayloadRedactionHints = (
  context: WebCodexRedactionContext,
  hints: HarvestedRedactionHints,
): WebCodexRedactionContext => ({
  ...context,
  projectRoots: [...(context.projectRoots ?? []), ...hints.projectRoots],
  knownHostnames: [...(context.knownHostnames ?? []), ...hints.hostnames],
  knownUsernames: [...(context.knownUsernames ?? []), ...hints.usernames],
  knownRunnerClientIds: [...(context.knownRunnerClientIds ?? []), ...hints.runnerClientIds],
});

const MAX_EMBEDDED_JSON_DEPTH = 8;

const tryParseJsonContainer = (text: string): unknown => {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return parseWebCodexJson(trimmed);
    } catch {
      return undefined;
    }
  }
  return undefined;
};

export const redactMcpResponsePayload = (
  payload: unknown,
  context: WebCodexRedactionContext,
  options?: { readonly isToolsList?: boolean },
): Schema.Json => {
  const isToolsList = options?.isToolsList ?? false;
  const effectiveMode = isToolsList ? "schema" : (context.mode ?? "strict");
  const enrichedContext = withPayloadRedactionHints(
    { ...context, mode: effectiveMode },
    collectPayloadRedactionHints(
      payload,
      context.redactIdentity?.probed !== true,
      effectiveMode === "code",
    ),
  );
  const root = asJsonObject(payload);
  const result = asJsonObject(root?.result);
  if (
    root !== undefined &&
    result !== undefined &&
    (Array.isArray(result.content) || Array.isArray(result.contents))
  ) {
    const structuredJson =
      result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : undefined;
    const redactedResult: Record<string, Schema.Json> = {};
    for (const [key, child] of Object.entries(result)) {
      if (enrichedContext.token && key.includes(enrichedContext.token)) continue;
      if (isPrivateEnvironmentKey(key, enrichedContext.stripScopeMetadata ?? false)) continue;
      redactedResult[key] =
        key === "content" && Array.isArray(child)
          ? child.map((item) => {
              const itemObj = asJsonObject(item);
              const isCodeStructuredMirror =
                enrichedContext.mode === "code" &&
                structuredJson !== undefined &&
                typeof itemObj?.text === "string" &&
                (() => {
                  const parsed = tryParseJsonContainer(itemObj.text);
                  return parsed !== undefined && JSON.stringify(parsed) === structuredJson;
                })();
              return redactValueRecursive(
                item,
                enrichedContext,
                false,
                false,
                isCodeStructuredMirror ? "mcpContentMirror" : "mcpContent",
                0,
                false,
                false,
                isCodeStructuredMirror ? undefined : "mcpContent",
              );
            })
          : key === "contents" && Array.isArray(child)
            ? child.map((item) =>
                redactValueRecursive(
                  item,
                  enrichedContext,
                  false,
                  false,
                  "contents",
                  0,
                  false,
                  false,
                  "mcpResultContents",
                ),
              )
            : redactValueRecursive(child, enrichedContext, isToolsList, false, normalizedKey(key));
    }
    return Object.fromEntries(
      Object.entries(root).map(([key, child]) => [
        key,
        key === "result"
          ? redactedResult
          : key === "id"
            ? child
            : redactValueRecursive(child, enrichedContext, false, false, normalizedKey(key)),
      ]),
    );
  }
  return redactValueRecursive(payload, enrichedContext, isToolsList, false);
};

const DATA_URL_IMAGE_PREFIX_RE = /^(data:image\/[a-z0-9.+-]+;base64,)/i;
const DATA_URL_AUDIO_PREFIX_RE = /^(data:audio\/[a-z0-9.+-]+;base64,)/i;
const PLAINTEXT_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i;

// Iterative O(n) canonical RFC 4648 base64 decoder (avoids RegExp stack overflow on large WAVs
// and rejects spaces, invalid characters, and noncanonical padding bits).
const decodeStrictCanonicalBase64 = (rawBody: string): Buffer | undefined => {
  let clean = "";
  for (let i = 0; i < rawBody.length; i += 1) {
    const code = rawBody.charCodeAt(i);
    if (code === 10 || code === 13) continue;
    const isValid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47 ||
      code === 61;
    if (!isValid) return undefined;
    clean += rawBody[i]!;
  }
  if (clean.length < 4 || clean.length % 4 !== 0) return undefined;
  const firstPad = clean.indexOf("=");
  if (firstPad !== -1 && firstPad < clean.length - 2) return undefined;
  const bytes = Buffer.from(clean, "base64");
  if (bytes.toString("base64") !== clean) return undefined;
  return bytes;
};

const isValidPngStructure = (bytes: Buffer): boolean => {
  if (
    bytes.length < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return false;
  }
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("latin1");
    const nextOffset = offset + 12 + length;
    if (length > 0x7fffffff || nextOffset > bytes.length) return false;
    if (
      NodeZlib.crc32(bytes.subarray(offset + 4, nextOffset - 4)) !==
      bytes.readUInt32BE(nextOffset - 4)
    ) {
      return false;
    }
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) return false;
      sawIhdr = true;
    } else if (type === "IDAT") {
      sawIdat = true;
    } else if (type === "IEND") {
      if (length !== 0) return false;
      sawIend = true;
      offset = nextOffset;
      break;
    }
    offset = nextOffset;
  }
  return sawIhdr && sawIdat && sawIend && offset === bytes.length;
};

const isValidJpegStructure = (bytes: Buffer): boolean => {
  if (
    bytes.length < 6 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[bytes.length - 2] !== 0xff ||
    bytes[bytes.length - 1] !== 0xd9
  ) {
    return false;
  }
  let offset = 2;
  let inScan = false;
  let sawScan = false;
  while (offset < bytes.length) {
    const start = inScan ? bytes.indexOf(0xff, offset) : offset;
    if (start < 0 || bytes[start] !== 0xff) return false;
    offset = start + 1;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker !== undefined && marker >= 0xd0 && marker <= 0xd7))) {
      continue;
    }
    if (marker === 0xd9) return sawScan && offset === bytes.length;
    if (marker === 0x01) continue;
    if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) return false;
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    const end = offset + length;
    if (length < 2 || end > bytes.length) return false;
    const payload = bytes.subarray(offset + 2, end);
    if (marker === 0xe0 && payload.toString("latin1", 0, 5) === "JFIF\0" && payload.length < 14) {
      return false;
    }
    inScan = marker === 0xda || (inScan && marker === 0xdc);
    sawScan ||= inScan;
    offset = end;
  }
  return false;
};

const isValidVp8Payload = (bytes: Buffer, offset: number, size: number): boolean => {
  if (size <= 10) return false;
  const frameTag = bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
  if ((frameTag & 0x01) !== 0) return false;
  const firstPartitionSize = frameTag >>> 5;
  if (firstPartitionSize === 0 || 10 + firstPartitionSize > size) return false;
  if (bytes[offset + 3] !== 0x9d || bytes[offset + 4] !== 0x01 || bytes[offset + 5] !== 0x2a) {
    return false;
  }
  const width = (bytes[offset + 6]! | (bytes[offset + 7]! << 8)) & 0x3fff;
  const height = (bytes[offset + 8]! | (bytes[offset + 9]! << 8)) & 0x3fff;
  return width > 0 && height > 0;
};

const isValidVp8lPayload = (bytes: Buffer, offset: number, size: number): boolean =>
  size > 5 && bytes[offset] === 0x2f && bytes[offset + 4]! >>> 5 === 0;

const isValidAnmfPayload = (bytes: Buffer, offset: number, size: number): boolean => {
  if (size < 24) return false;
  const end = offset + size;
  let pos = offset + 16;
  let sawAlph = false;
  let sawFrameData = false;
  while (pos < end) {
    if (pos + 8 > end) return false;
    const subFourcc = bytes.subarray(pos, pos + 4).toString("latin1");
    const subSize = bytes.readUInt32LE(pos + 4);
    const subPayload = pos + 8;
    const subNext = subPayload + subSize + (subSize % 2);
    if (subNext > end) return false;
    if (subFourcc === "ALPH") {
      if (sawAlph || sawFrameData || subSize < 1) return false;
      sawAlph = true;
    } else if (subFourcc === "VP8 ") {
      if (sawFrameData || !isValidVp8Payload(bytes, subPayload, subSize)) return false;
      sawFrameData = true;
    } else if (subFourcc === "VP8L") {
      if (sawAlph || sawFrameData || !isValidVp8lPayload(bytes, subPayload, subSize)) return false;
      sawFrameData = true;
    } else {
      return false;
    }
    pos = subNext;
  }
  return sawFrameData && pos === end;
};

const isValidWebpStructure = (bytes: Buffer): boolean => {
  if (
    bytes.length < 20 ||
    bytes.subarray(0, 4).toString("latin1") !== "RIFF" ||
    bytes.subarray(8, 12).toString("latin1") !== "WEBP"
  ) {
    return false;
  }
  const riffEnd = 8 + bytes.readUInt32LE(4);
  if (riffEnd < 20 || riffEnd !== bytes.length) return false;
  let offset = 12;
  let hasVp8xAnimationFlag = false;
  let sawAnim = false;
  let sawAlph = false;
  let sawStillImage = false;
  let sawAnimationFrame = false;
  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) return false;
    const fourcc = bytes.subarray(offset, offset + 4).toString("latin1");
    const size = bytes.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;
    const nextOffset = payloadOffset + size + (size % 2);
    if (nextOffset > riffEnd) return false;
    if (fourcc === "VP8X") {
      if (offset !== 12 || size !== 10) return false;
      hasVp8xAnimationFlag = (bytes[payloadOffset]! & 0x02) !== 0;
    } else if (fourcc === "ANIM") {
      if (!hasVp8xAnimationFlag || sawAnim || sawStillImage || sawAnimationFrame || size !== 6) {
        return false;
      }
      sawAnim = true;
    } else if (fourcc === "ALPH") {
      if (sawAlph || sawStillImage || sawAnimationFrame || size < 1) return false;
      sawAlph = true;
    } else if (fourcc === "VP8 ") {
      if (
        hasVp8xAnimationFlag ||
        sawStillImage ||
        sawAnimationFrame ||
        !isValidVp8Payload(bytes, payloadOffset, size)
      ) {
        return false;
      }
      sawStillImage = true;
    } else if (fourcc === "VP8L") {
      if (
        hasVp8xAnimationFlag ||
        sawAlph ||
        sawStillImage ||
        sawAnimationFrame ||
        !isValidVp8lPayload(bytes, payloadOffset, size)
      ) {
        return false;
      }
      sawStillImage = true;
    } else if (fourcc === "ANMF") {
      if (
        !hasVp8xAnimationFlag ||
        !sawAnim ||
        sawAlph ||
        sawStillImage ||
        !isValidAnmfPayload(bytes, payloadOffset, size)
      ) {
        return false;
      }
      sawAnimationFrame = true;
    }
    offset = nextOffset;
  }
  return (
    (hasVp8xAnimationFlag ? sawAnim && sawAnimationFrame : sawStillImage) && offset === riffEnd
  );
};

const isValidGifStructure = (bytes: Buffer): boolean => {
  if (bytes.length < 15) return false;
  const header = bytes.subarray(0, 6).toString("latin1");
  if (header !== "GIF87a" && header !== "GIF89a") return false;
  const packed = bytes[10]!;
  let offset = 13 + ((packed & 0x80) === 0 ? 0 : 3 * (2 << (packed & 0x07)));
  if (offset >= bytes.length) return false;
  let sawImage = false;
  const skipSubBlocks = (): boolean => {
    while (offset < bytes.length) {
      const subLen = bytes[offset]!;
      offset += 1;
      if (subLen === 0) return true;
      offset += subLen;
      if (offset > bytes.length) return false;
    }
    return false;
  };
  while (offset < bytes.length) {
    const introducer = bytes[offset]!;
    offset += 1;
    if (introducer === 0x3b) {
      return sawImage && offset === bytes.length;
    }
    if (introducer === 0x2c) {
      if (offset + 9 >= bytes.length) return false;
      const imgPacked = bytes[offset + 8]!;
      offset += 10 + ((imgPacked & 0x80) === 0 ? 0 : 3 * (2 << (imgPacked & 0x07)));
      if (!skipSubBlocks()) return false;
      sawImage = true;
      continue;
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) return false;
      offset += 1;
      if (!skipSubBlocks()) return false;
      continue;
    }
    return false;
  }
  return false;
};

const isLikelyIsobmffBytes = (bytes: Buffer): boolean =>
  bytes.length >= 12 && bytes.subarray(4, 8).toString("latin1") === "ftyp";

// Only admit structurally valid formats that stripImageMetadata strips (JPEG/PNG/WebP/GIF/ISOBMFF).
const isRecognizedImageBytes = (bytes: Buffer): boolean =>
  isValidJpegStructure(bytes) ||
  isValidPngStructure(bytes) ||
  isValidWebpStructure(bytes) ||
  isValidGifStructure(bytes) ||
  isLikelyIsobmffBytes(bytes);

const isLikelyBase64AudioPayload = (raw: string, token: string | undefined): boolean => {
  if (PLAINTEXT_BEARER_RE.test(raw) || scrubSecrets(raw) !== raw) return false;
  const prefixMatch = DATA_URL_AUDIO_PREFIX_RE.exec(raw);
  const body = prefixMatch ? raw.slice(prefixMatch[1]!.length) : raw;
  const bytes = decodeStrictCanonicalBase64(body);
  if (bytes === undefined) return false;
  const decoded = bytes.toString("utf8");
  if (token !== undefined && token.length > 0 && decoded.includes(token)) return false;
  if (PLAINTEXT_BEARER_RE.test(decoded) || scrubSecrets(decoded) !== decoded) return false;
  return true;
};

const sanitizeImageBase64 = (raw: string): string | undefined => {
  const prefixMatch = DATA_URL_IMAGE_PREFIX_RE.exec(raw);
  const prefix = prefixMatch?.[1] ?? "";
  const body = prefixMatch ? raw.slice(prefix.length) : raw;
  const bytes = decodeStrictCanonicalBase64(body);
  if (bytes === undefined || !isRecognizedImageBytes(bytes)) return undefined;
  const strippedOption = Effect.runSync(Effect.option(stripImageMetadata(bytes)));
  if (strippedOption._tag === "None") return undefined;
  const stripped = strippedOption.value;
  if (stripped.equals(bytes)) return raw;
  return `${prefix}${Buffer.from(stripped).toString("base64")}`;
};

type McpMediaSlot = "mcpContent" | "mcpResultContents" | "mcpEmbeddedResource";

const redactValueRecursive = (
  value: unknown,
  context: WebCodexRedactionContext,
  preserveSchemaPropertyKeys: boolean,
  insidePropertiesMap: boolean,
  parentKey?: string,
  embeddedDepth = 0,
  insideSchemaLiteral = false,
  insideSchemaMap = false,
  mediaSlot?: McpMediaSlot,
): Schema.Json => {
  if (typeof value === "string") {
    const isMirrorText = parentKey === "mcpContentMirrorText";
    const isStructuredContentText = parentKey === "mcpContentText" && context.mode !== "code";
    if (
      embeddedDepth < MAX_EMBEDDED_JSON_DEPTH &&
      (isMirrorText ||
        isStructuredContentText ||
        ((context.mode === "strict" || context.mode === "diagnostic") && !insidePropertiesMap))
    ) {
      const parsed = tryParseJsonContainer(value);
      if (parsed !== undefined) {
        const redacted = JSON.stringify(
          redactValueRecursive(
            parsed,
            context,
            false,
            false,
            parentKey,
            embeddedDepth + 1,
            insideSchemaLiteral,
            false,
          ),
        );
        if (isMirrorText || isStructuredContentText || redacted !== JSON.stringify(parsed)) {
          return redacted;
        }
      }
    }
    const isSchemaStructuralField =
      insideSchemaLiteral ||
      ((insidePropertiesMap || context.mode === "schema") &&
        !(parentKey !== undefined && SCHEMA_HUMAN_TEXT_KEYS.has(parentKey)));
    if (isSchemaStructuralField) {
      const base = scrubSecrets(
        redactSecretAndOrigin(
          value,
          context.token,
          context.origin,
          context.boundProject,
          parentKey !== undefined && RESPONSE_RESOURCE_URI_KEYS.has(parentKey),
          true,
        ),
      );
      return insideSchemaLiteral && context.redactIdentity !== undefined
        ? context.redactIdentity(base, { privateTermsOnly: true })
        : base;
    }
    const isCodeContentField =
      context.mode === "code" && (parentKey === undefined || CODE_MODE_CONTENT_KEYS.has(parentKey));
    return redactWebCodexText(
      value,
      context,
      parentKey === "path",
      parentKey !== undefined && RESPONSE_RESOURCE_URI_KEYS.has(parentKey),
      !isCodeContentField,
    );
  }
  if (typeof value === "number" && context.redactIdentity !== undefined) {
    if (!insidePropertiesMap && context.mode !== "schema") {
      const text = String(value);
      const redacted = context.redactIdentity(text);
      return redacted === text ? value : redacted;
    }
    if (insideSchemaLiteral) {
      const text = String(value);
      const redacted = context.redactIdentity(text, { privateTermsOnly: true });
      return redacted === text ? value : redacted;
    }
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) {
    return value.map((item) =>
      redactValueRecursive(
        item,
        context,
        preserveSchemaPropertyKeys,
        insidePropertiesMap,
        parentKey,
        embeddedDepth,
        insideSchemaLiteral,
        false,
      ),
    );
  }
  const obj = asJsonObject(value);
  if (obj === undefined) return null;
  const includeScopeMetadata = context.stripScopeMetadata ?? false;
  const policy = insidePropertiesMap ? undefined : getStructuredRecordPolicy(obj, parentKey);
  const envelope = obj.jsonrpc === "2.0";
  const next: Record<string, Schema.Json> = { __proto__: null } as Record<string, Schema.Json>;
  for (const [key, child] of Object.entries(obj)) {
    if (context.token !== undefined && context.token.length > 0 && key.includes(context.token)) {
      continue;
    }
    const normalized = normalizedKey(key);
    const literalSafeKey = insideSchemaLiteral
      ? scrubSecrets(
          redactSecretAndOrigin(
            key,
            context.token,
            context.origin,
            context.boundProject,
            false,
            true,
          ),
        )
      : key;
    const outputKey =
      insideSchemaLiteral && context.redactIdentity !== undefined
        ? context.redactIdentity(literalSafeKey, { privateTermsOnly: true })
        : insideSchemaLiteral
          ? literalSafeKey
          : envelope ||
              insidePropertiesMap ||
              context.mode === "schema" ||
              parentKey === "mcpContent" ||
              parentKey === "mcpContentMirror"
            ? key
            : (context.redactIdentity?.(key) ?? key);
    if (envelope && key === "id") {
      next[key] = child;
      continue;
    }
    if (key === "serverTimeZone" && typeof child === "string" && child === context.serverTimeZone) {
      next[key] = child;
      continue;
    }
    if (
      !insidePropertiesMap &&
      (isPrivateEnvironmentKey(key, includeScopeMetadata) || policy?.privateFields?.has(normalized))
    ) {
      continue;
    }
    if (
      !insidePropertiesMap &&
      OPAQUE_PROTOCOL_TOKEN_KEYS.has(normalized) &&
      typeof child === "string" &&
      SAFE_OBSERVATION_CURSOR_LITERAL.test(child) &&
      !IPV4_CONTAINS_CHECK.test(child)
    ) {
      const secretSafe = scrubSecrets(
        redactSecretAndOrigin(child, context.token, context.origin, context.boundProject, false),
      );
      next[key] = redactKnownIdentifiers(
        context.redactIdentity?.(secretSafe) ?? secretSafe,
        context.knownRunnerClientIds ?? [],
        "[redacted-host]",
      );
      continue;
    }
    if (
      !insidePropertiesMap &&
      BOUND_PROJECT_ALIAS_KEYS.has(normalized) &&
      typeof child === "string" &&
      context.boundProject !== undefined &&
      child.trim() === context.boundProject
    ) {
      next[key] = "workspace";
      continue;
    }
    if (
      !insidePropertiesMap &&
      (RUNNER_PLACEHOLDER_KEYS.has(normalized) || policy?.hostAliases?.has(normalized)) &&
      typeof child === "string"
    ) {
      next[key] = "[redacted-host]";
      continue;
    }
    // Preserve binary media blobs only on verified top-level MCP media slots (never reachable
    // via arbitrary JSON property names), failing closed on malformed or credential-bearing payloads.
    if (typeof child === "string" && mediaSlot !== undefined) {
      const mimeType = typeof obj.mimeType === "string" ? obj.mimeType.toLowerCase() : "";
      const hasToken =
        context.token !== undefined && context.token.length > 0 && child.includes(context.token);
      const isImageBlob =
        (key === "blob" &&
          (mediaSlot === "mcpResultContents" || mediaSlot === "mcpEmbeddedResource") &&
          mimeType.startsWith("image/")) ||
        (key === "data" && mediaSlot === "mcpContent" && obj.type === "image");
      if (isImageBlob) {
        next[key] = !hasToken ? (sanitizeImageBase64(child) ?? "") : "";
        continue;
      }
      const isAudioBlob =
        (key === "blob" &&
          (mediaSlot === "mcpResultContents" || mediaSlot === "mcpEmbeddedResource") &&
          mimeType.startsWith("audio/")) ||
        (key === "data" && mediaSlot === "mcpContent" && obj.type === "audio");
      if (isAudioBlob) {
        next[key] = !hasToken && isLikelyBase64AudioPayload(child, context.token) ? child : "";
        continue;
      }
    }
    const nextInsideSchema =
      insidePropertiesMap ||
      key === "input_schema" ||
      key === "output_schema" ||
      (preserveSchemaPropertyKeys && (key === "inputSchema" || key === "outputSchema"));
    const inSchemaObject = nextInsideSchema || context.mode === "schema";
    const nextInsideSchemaLiteral =
      insideSchemaLiteral ||
      (!insideSchemaMap && inSchemaObject && SCHEMA_LITERAL_VALUE_KEYS.has(key));
    const nextInsideSchemaMap =
      !insideSchemaMap && !nextInsideSchemaLiteral && inSchemaObject && SCHEMA_MAP_KEYS.has(key);
    if (typeof child === "string" && policy?.safeStrings?.get(normalized)?.has(child)) {
      // Even a protocol status can coincide with a learned identifier or the configured token.
      const secretSafe = scrubSecrets(
        redactSecretAndOrigin(child, context.token, context.origin, context.boundProject, false),
      );
      next[key] = redactKnownIdentifiers(
        redactKnownIdentifiers(
          context.redactIdentity?.(secretSafe) ?? secretSafe,
          [
            ...(context.knownHostnames ?? []),
            ...(context.knownRunnerClientIds ?? []),
            extractNonLoopbackHost(context.origin) ?? "",
          ],
          "[redacted-host]",
        ),
        context.knownUsernames ?? [],
        "[redacted-user]",
      );
      continue;
    }
    next[outputKey] = redactValueRecursive(
      child,
      context,
      preserveSchemaPropertyKeys,
      nextInsideSchema,
      (parentKey === "mcpContent" || parentKey === "mcpContentMirror") && key === "text"
        ? parentKey === "mcpContentMirror"
          ? "mcpContentMirrorText"
          : "mcpContentText"
        : normalized,
      embeddedDepth,
      nextInsideSchemaLiteral,
      nextInsideSchemaMap,
      mediaSlot === "mcpContent" && obj.type === "resource" && key === "resource"
        ? "mcpEmbeddedResource"
        : undefined,
    );
  }
  return next;
};
