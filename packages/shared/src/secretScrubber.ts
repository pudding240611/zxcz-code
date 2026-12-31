/**
 * Unified secret scrubber and detector.
 * Curated token patterns and 3-phase Base64 prefilter concepts adapted from
 * betterleaks/betterleaks (MIT License, https://github.com/betterleaks/betterleaks).
 */
import { redactStructuredDlp } from "./structuredDlp.ts";

export const REDACTED_SECRET = "[redacted-secret]";

export interface ScrubSecretsOptions {
  readonly structuredOnly?: boolean;
  readonly json?: boolean;
}

const ALREADY_REDACTED = new Set([REDACTED_SECRET, "<redacted>"]);

const SENSITIVE_HEADER_NAMES = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "cf-access-client-secret",
  "cf-access-jwt-assertion",
  "cf-connecting-ip",
  "cf-ipcountry",
  "x-forwarded-for",
  "accept-language",
  "user-agent",
  "x-api-key",
  "x-auth-token",
  "x-session-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
] as const;

const SENSITIVE_HEADER_SET = new Set<string>(SENSITIVE_HEADER_NAMES);
const SENSITIVE_HEADER_GROUP = SENSITIVE_HEADER_NAMES.join("|");
const SENSITIVE_HEADER_KEYWORDS: ReadonlyArray<string> = [
  "authorization",
  "cookie",
  "cf-access",
  "cf-connecting-ip",
  "cf-ipcountry",
  "x-forwarded-for",
  "accept-language",
  "user-agent",
  "x-api-key",
  "x-auth-token",
  "x-session-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
];

function containsAnyKeyword(haystack: string, keywords: ReadonlyArray<string>): boolean {
  for (let i = 0; i < keywords.length; i += 1) {
    if (haystack.includes(keywords[i]!)) return true;
  }
  return false;
}

const KNOWN_TOKEN_KEYWORDS: ReadonlyArray<string> = [
  "PRIVATE KEY",
  "eyJ",
  "sk-",
  "AIza",
  "hf_",
  "xai-",
  "gsk_",
  "pplx-",
  "r8_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "glpat-",
  "gldt-",
  "glrt-",
  "glcbt-",
  "gitea_",
  "npm_",
  "pypi-",
  "rubygems_",
  "PMAK-",
  "lin_api_",
  "AKIA",
  "ASIA",
  "AIDA",
  "AROA",
  "LTAI",
  "AKID",
  "dop_v1_",
  "doo_v1_",
  "dor_v1_",
  "sbp_",
  "pscale_",
  "napi_",
  "dapi",
  "hvs.",
  "hvb.",
  "dp.st.",
  "dp.pt.",
  "dp.sa.",
  "dp.ct.",
  "pul-",
  "fo1_",
  "rnd_",
  "AGE-SECRET-KEY-",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxs-",
  "xoxr-",
  "xapp-",
  "sk_live_",
  "sk_test_",
  "rk_live_",
  "rk_test_",
  "whsec_",
  "SG.",
  "sq0atp-",
  "sq0csp-",
  "shpat_",
  "shpca_",
  "shppa_",
  "shpss_",
  "tfp_",
  "wc_pat_",
  "wc_pair_",
  "wc_agent_",
];

const KNOWN_TOKEN_KEYWORDS_LOWER: ReadonlyArray<string> = KNOWN_TOKEN_KEYWORDS.map((kw) =>
  kw.toLowerCase(),
);

const OTEL_HEADER_PREFIXES = ["http.request.header.", "http.response.header."] as const;

export function isSensitiveHeaderAttribute(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_HEADER_SET.has(lower)) return true;
  for (const prefix of OTEL_HEADER_PREFIXES) {
    if (lower.startsWith(prefix) && SENSITIVE_HEADER_SET.has(lower.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

const SECRET_QUERY_PARAM_GROUP = [
  "access_token",
  "refresh_token",
  "id_token",
  "auth_token",
  "session_token",
  "api_token",
  "private_token",
  "csrf_token",
  "token",
  "api_key",
  "apikey",
  "x-api-key",
  "access_key",
  "secret_key",
  "client_key",
  "key",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "x-goog-signature",
  "x-goog-credential",
  "signature",
  "sig",
  "auth_code",
  "code",
  "password",
  "passwd",
  "pwd",
  "client_secret",
  "api_secret",
  "secret",
  "session_id",
  "session",
  "sid",
  "auth",
  "wsTicket",
  "dpop",
].join("|");

const PEM_BEGIN_RE = /-----BEGIN ((?:[A-Z0-9]+ ){0,6}PRIVATE KEY(?: BLOCK)?)-----/gi;

function findJsonFieldEnd(text: string, from: number): number {
  let pos = from;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === '"') return pos;
    pos += 1;
  }
  return text.length;
}

// Linear scan: in raw mode an unmatched BEGIN redacts to end of text; in json mode each block is bounded by the next unescaped quote.
function scrubPemPrivateKeys(text: string, json: boolean): string {
  if (!text.includes("PRIVATE KEY")) return text;

  PEM_BEGIN_RE.lastIndex = 0;
  let result = "";
  let cursor = 0;
  let cachedFieldEnd = -1;
  let nextAnyEnd = json ? text.indexOf("-----END ") : -1;

  for (;;) {
    const match = PEM_BEGIN_RE.exec(text);
    if (match === null) break;

    const start = match.index;
    const afterBegin = start + match[0].length;
    if (start < cursor) continue;

    const endMarker = `-----END ${match[1]!}-----`;
    if (json) {
      if (afterBegin >= cachedFieldEnd) {
        cachedFieldEnd = findJsonFieldEnd(text, afterBegin);
      }
      const fieldEnd = cachedFieldEnd;
      if (nextAnyEnd !== -1 && nextAnyEnd < afterBegin) {
        nextAnyEnd = text.indexOf("-----END ", afterBegin);
      }
      let blockEnd = fieldEnd;
      let probe = nextAnyEnd;
      while (probe !== -1 && probe + endMarker.length <= fieldEnd) {
        if (text.startsWith(endMarker, probe)) {
          blockEnd = probe + endMarker.length;
          break;
        }
        probe = text.indexOf("-----END ", probe + 9);
      }
      result += text.slice(cursor, start) + REDACTED_SECRET;
      cursor = blockEnd;
      PEM_BEGIN_RE.lastIndex = blockEnd;
      continue;
    }

    const endIndex = text.indexOf(endMarker, afterBegin);
    if (endIndex === -1) {
      return result + text.slice(cursor, start) + REDACTED_SECRET;
    }

    const blockEnd = endIndex + endMarker.length;
    result += text.slice(cursor, start) + REDACTED_SECRET;
    cursor = blockEnd;
    PEM_BEGIN_RE.lastIndex = blockEnd;
  }

  return cursor === 0 ? text : result + text.slice(cursor);
}

const JSON_HEADER_STRING_RE = new RegExp(
  `("(?:(?:http\\.(?:request|response)\\.header\\.)?(?:${SENSITIVE_HEADER_GROUP}))"[ \\t]*:[ \\t]*)"((?:[^"\\\\]|\\\\.)*)"`,
  "gi",
);

const JSON_HEADER_ARRAY_RE = new RegExp(
  `("(?:(?:http\\.(?:request|response)\\.header\\.)?(?:${SENSITIVE_HEADER_GROUP}))"[ \\t]*:[ \\t]*\\[)([^\\]]*)(\\])`,
  "gi",
);

const JSON_STRING_LITERAL_RE = /"((?:[^"\\]|\\.)*)"/g;

const ESCAPED_JSON_HEADER_STRING_RE = new RegExp(
  `(\\\\"(?:(?:http\\.(?:request|response)\\.header\\.)?(?:${SENSITIVE_HEADER_GROUP}))\\\\"[ \\t]*:[ \\t]*\\\\")((?:[^"\\\\]|\\\\\\\\|\\\\(?![\\\\"]))*)(\\\\")`,
  "gi",
);

const RAW_HEADER_LINE_RE = new RegExp(
  `(?<=^|[\\r\\n'"]|\\\\n|\\\\r|\\\\")((?:${SENSITIVE_HEADER_GROUP}))([ \\t]*:[ \\t]*)((?:[^"'\\r\\n\\\\]|\\\\(?![rn"\\\\]))+)`,
  "gi",
);

const JSON_URL_QUERY_STRING_RE = /("url\.query"[ \t]*:[ \t]*)"((?:[^"\\]|\\.)*)"/gi;

const URL_QUERY_VALUE_PATTERN = `(?:\\[redacted-secret\\]|<redacted>|[^&#"'\\s\\\\<>}\\])]+)`;

const URL_QUERY_SECRET_RE = new RegExp(
  `((?:(?<!&)[?&]|&amp;|\\\\u0026)(?:${SECRET_QUERY_PARAM_GROUP})=)(${URL_QUERY_VALUE_PATTERN})`,
  "gi",
);

const BARE_QUERY_SECRET_RE = new RegExp(
  `((?:^|(?<!&)[?&]|&amp;|\\\\u0026)(?:${SECRET_QUERY_PARAM_GROUP})=)(${URL_QUERY_VALUE_PATTERN})`,
  "gi",
);

const URL_USERINFO_SECRET_RE =
  /((?:https?|wss?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?|mssql|clickhouse):\/\/[^/@"'\s\\:]+:)([^/@"'\s\\]+)(@)/gi;

const BEARER_TOKEN_RE =
  /(?:(?<=\\[nrt])|(?<![A-Za-z0-9_-]))(Bearer(?:[ \t]|\\t)+)([A-Za-z0-9._~+/-]{16,}=*)/gi;

const LEGACY_RUNNER_TOKEN_SUFFIX_PATTERN = "[A-Za-z0-9._-]{7,}[A-Za-z0-9_-]";

/**
 * Curated high-value MIT secret token patterns (aligned with betterleaks MIT catalog).
 * Inline allowlist comments (e.g. `gitleaks:allow`) are intentionally ignored.
 */
const BETTERLEAKS_TOKEN_PATTERNS: ReadonlyArray<string> = [
  // AI & LLM providers
  "sk-(?:proj-|svcacct-|admin-|ant-(?:api\\d+-)?|or-v1-)?[A-Za-z0-9_-]{16,}",
  "AIza[A-Za-z0-9_-]{35}",
  "hf_[A-Za-z0-9]{20,}",
  "xai-[A-Za-z0-9]{16,128}",
  "gsk_[A-Za-z0-9]{20,}",
  "pplx-[A-Za-z0-9]{24,}",
  "r8_[A-Za-z0-9]{24,}",
  // Forges & package registries
  "gh[pousr]_[A-Za-z0-9]{20,}",
  "github_pat_[A-Za-z0-9_]{20,}",
  "glpat-[A-Za-z0-9_-]{18,}",
  "gldt-[A-Za-z0-9_-]{18,}",
  "glrt-[A-Za-z0-9_-]{18,}",
  "glcbt-[A-Za-z0-9_-]{18,}",
  "gitea_[A-Za-z0-9]{20,}",
  "npm_[A-Za-z0-9]{20,}",
  "pypi-[A-Za-z0-9_-]{20,}",
  "rubygems_[A-Fa-f0-9]{48}",
  "PMAK-[A-Fa-f0-9]{24}-[A-Fa-f0-9]{34}",
  "lin_api_[A-Za-z0-9]{32,}",
  // Cloud, databases & secret managers
  "(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}",
  "LTAI[A-Za-z0-9]{16,24}",
  "AKID[A-Za-z0-9]{32}",
  "do[por]_v1_[A-Fa-f0-9]{64}",
  "sbp_[A-Fa-f0-9]{40}",
  "pscale_(?:tkn|oauth|pw)_[A-Za-z0-9_.-]{20,}",
  "napi_[A-Za-z0-9]{32,}",
  "dapi[A-Fa-f0-9]{32}(?:-\\d)?",
  "hv[sb]\\.[A-Za-z0-9_-]{20,}",
  "dp\\.(?:st|pt|sa|ct)\\.[A-Za-z0-9_-]{20,}",
  "pul-[A-Fa-f0-9]{40}",
  "fo1_[A-Za-z0-9_-]{32,}",
  "rnd_[A-Za-z0-9]{24,}",
  "AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}",
  // Messaging, email & payments
  "xox[bpasr]-[A-Za-z0-9-]{10,}",
  "xapp-\\d-[A-Z0-9]+-\\d+-[a-z0-9]+",
  "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}",
  "whsec_[A-Za-z0-9]{24,}",
  "SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}",
  "sq0(?:atp|csp)-[A-Za-z0-9_-]{22,43}",
  "shp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}",
  "tfp_[A-Za-z0-9_-]{32,}",
  // Historical legacy runner tokens
  `wc_(?:pat|pair|agent)_${LEGACY_RUNNER_TOKEN_SUFFIX_PATTERN}`,
];

const BETTERLEAKS_ALNUM_TOKEN_PATTERNS = BETTERLEAKS_TOKEN_PATTERNS.filter(
  (pattern) =>
    !pattern.endsWith("_-]{16,}") &&
    !pattern.endsWith("_-]{35}") &&
    !pattern.endsWith("_-]{18,}") &&
    !pattern.endsWith("_-]{20,}") &&
    !pattern.endsWith("_-]{32,}") &&
    !pattern.endsWith("_-]{43}") &&
    !pattern.endsWith("_-]{22,43}") &&
    !pattern.endsWith(".-]{20,}") &&
    !pattern.endsWith("-]{10,}") &&
    !pattern.includes("LEGACY_RUNNER") &&
    !pattern.startsWith("wc_") &&
    !pattern.startsWith("PMAK-") &&
    !pattern.startsWith("dapi") &&
    !pattern.startsWith("xapp-"),
);
const BETTERLEAKS_ALNUM_SET = new Set(BETTERLEAKS_ALNUM_TOKEN_PATTERNS);
const BETTERLEAKS_HYPHEN_TOKEN_PATTERNS = BETTERLEAKS_TOKEN_PATTERNS.filter(
  (pattern) => !BETTERLEAKS_ALNUM_SET.has(pattern),
);

const KNOWN_TOKEN_SOURCE = `(?:(?<=\\\\[nrt])|(?<![A-Za-z0-9_]))(?:(?:${BETTERLEAKS_ALNUM_TOKEN_PATTERNS.join("|")})(?![A-Za-z0-9_])|(?:${BETTERLEAKS_HYPHEN_TOKEN_PATTERNS.join("|")})(?![A-Za-z0-9_-]))`;

const KNOWN_TOKEN_RE = new RegExp(KNOWN_TOKEN_SOURCE, "g");
const KNOWN_TOKEN_CI_RE = new RegExp(KNOWN_TOKEN_SOURCE, "gi");

const AWS_SECRET_KEY_JSON_RE =
  /("(?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)"[ \t]*:[ \t]*)"([A-Za-z0-9/+=_-]{20,80})"/gi;

const AWS_SECRET_KEY_ESCAPED_JSON_RE =
  /(\\"(?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)\\"[ \t]*:[ \t]*\\")([A-Za-z0-9/+=_-]{20,80})(\\")/gi;

const AWS_SECRET_KEY_ASSIGN_RE =
  /(?:(?<=\\[nrt])|(?<![A-Za-z0-9_-]))((?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)[ \t]*[:=][ \t]*['"]?)([A-Za-z0-9/+=_-]{20,80})(?=['"]?(?:[^A-Za-z0-9/+=_-]|$))/gi;

const JWT_RE =
  /(?:(?<=\\[nrt])|(?<![A-Za-z0-9_.]))eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;

// 3-phase Base64 prefix prefilter + maxDecodeDepth=1 bounded short-window decoding.
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeAsciiBase64(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 3) {
    const b0 = input.charCodeAt(i);
    const has1 = i + 1 < input.length;
    const has2 = i + 2 < input.length;
    const b1 = has1 ? input.charCodeAt(i + 1) : 0;
    const b2 = has2 ? input.charCodeAt(i + 2) : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 0x3f]!;
    out += BASE64_ALPHABET[(triple >> 12) & 0x3f]!;
    out += has1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f]! : "=";
    out += has2 ? BASE64_ALPHABET[triple & 0x3f]! : "=";
  }
  return out;
}

/**
 * Computes the invariant Base64 character substrings for a secret prefix at all
 * three byte alignments (phase 0, 1, 2), dropping boundary characters that depend
 * on adjacent unknown bytes.
 */
function base64PhaseSignatures(prefix: string): ReadonlyArray<string> {
  const sigs: Array<string> = [];
  for (let phase = 0; phase < 3; phase += 1) {
    const padded = "A".repeat(phase) + prefix;
    const b64 = encodeAsciiBase64(padded).replace(/=+$/, "");
    // Leading characters influenced by the unknown preceding bytes:
    // phase 0 -> 0 chars; phase 1 -> 2 chars; phase 2 -> 3 chars.
    const start = phase === 0 ? 0 : phase === 1 ? 2 : 3;
    // Trailing character influenced by the next unknown byte if total bytes not divisible by 3.
    const end = padded.length % 3 === 0 ? b64.length : b64.length - 1;
    const sig = b64.slice(start, end);
    if (sig.length >= 4) {
      sigs.push(sig);
    }
  }
  return sigs;
}

const BASE64_TRACKED_PREFIXES: ReadonlyArray<string> = [
  "-----BEGIN ",
  "eyJhbGci",
  "sk-",
  "sk-proj-",
  "sk-ant-",
  "sk_live_",
  "rk_live_",
  "hf_",
  "xai-",
  "gsk_",
  "pplx-",
  "r8_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "glpat-",
  "gldt-",
  "glrt-",
  "gitea_",
  "AKIA",
  "ASIA",
  "xoxb-",
  "xoxp-",
  "AIza",
  "npm_",
  "pypi-",
  "lin_api_",
  "dop_v1_",
  "sbp_",
  "shpat_",
  "whsec_",
  "pscale_tkn_",
  "PMAK-",
  "AGE-SECRET-KEY-",
  "wc_pat_",
  "wc_pair_",
  "wc_agent_",
];

const BASE64_PHASE_SIGNATURES: ReadonlyArray<string> = Array.from(
  new Set(BASE64_TRACKED_PREFIXES.flatMap(base64PhaseSignatures)),
);

// Do not exclude `=` on the left so `key=<base64>` assignments are matched cleanly.
const BASE64_CANDIDATE_RE = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{24,}={0,2}(?![A-Za-z0-9+/_=-])/g;
const BASE64_CHUNK_CHARS = 4096;
const BASE64_CHUNK_OVERLAP_CHARS = 256; // multiple of 4 to preserve Base64 quartet alignment
const MAX_BASE64_DECODE_DEPTH = 3;
const MAX_BASE64_TOTAL_DECODED_BYTES = 512 * 1024;

function decodeBase64Chunk(token: string): string | undefined {
  const normalized = token.replace(/-/g, "+").replace(/_/g, "/");
  const mod = normalized.length % 4;
  if (mod === 1) return undefined;
  const padded = mod === 0 ? normalized : normalized + "=".repeat(4 - mod);
  try {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(padded, "base64").toString("utf8");
    }
    if (typeof atob === "function") {
      return atob(padded);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isLikelyBase64Candidate(candidate: string): boolean {
  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  let hasBase64Punct = false;
  for (let i = 0; i < candidate.length; i += 1) {
    const code = candidate.charCodeAt(i);
    if (code >= 65 && code <= 90) hasUpper = true;
    else if (code >= 97 && code <= 122) hasLower = true;
    else if (code >= 48 && code <= 57) hasDigit = true;
    else if (code === 43 || code === 47 || code === 61) hasBase64Punct = true;
    if ((hasUpper && hasLower) || (hasUpper && hasDigit) || hasBase64Punct) {
      return true;
    }
  }
  return false;
}

function containsPlaintextKnownSecret(text: string, caseInsensitive = false): boolean {
  const hasKeyword = caseInsensitive
    ? containsAnyKeyword(text.toLowerCase(), KNOWN_TOKEN_KEYWORDS_LOWER)
    : containsAnyKeyword(text, KNOWN_TOKEN_KEYWORDS);
  if (!hasKeyword) return false;
  PEM_BEGIN_RE.lastIndex = 0;
  if (
    (caseInsensitive ? text.toLowerCase().includes("private key") : text.includes("PRIVATE KEY")) &&
    PEM_BEGIN_RE.test(text)
  ) {
    return true;
  }
  const tokenRe = caseInsensitive ? KNOWN_TOKEN_CI_RE : KNOWN_TOKEN_RE;
  tokenRe.lastIndex = 0;
  if (tokenRe.test(text)) return true;
  JWT_RE.lastIndex = 0;
  if (text.includes("eyJ") && JWT_RE.test(text)) return true;
  return false;
}

function candidateDecodesToSecret(
  candidate: string,
  depth: number,
  budget: { remainingBytes: number },
): boolean {
  if (!isLikelyBase64Candidate(candidate)) return false;
  if (depth > MAX_BASE64_DECODE_DEPTH) return false;
  // Fail closed when the shared decode budget is exhausted so uninspected encoded blobs
  // are never silently passed through to memory/roaming or model output.
  if (budget.remainingBytes <= 0) return true;

  const inspectChunk = (chunk: string, isContinuationChunk: boolean): boolean => {
    const estimatedBytes = Math.floor((chunk.length * 3) / 4);
    if (budget.remainingBytes <= 0) return true;
    budget.remainingBytes -= estimatedBytes;
    const decoded = decodeBase64Chunk(chunk);
    if (decoded === undefined || decoded.length === 0) return false;
    if (containsPlaintextKnownSecret(decoded)) return true;
    if (depth < MAX_BASE64_DECODE_DEPTH && decoded.length >= 24) {
      const innerRe = new RegExp(BASE64_CANDIDATE_RE.source, "g");
      for (;;) {
        const innerMatch = innerRe.exec(decoded);
        if (innerMatch === null) break;
        const innerCandidate = innerMatch[0];
        if (candidateDecodesToSecret(innerCandidate, depth + 1, budget)) {
          return true;
        }
        // When a long outer Base64 blob is sliced across windows, an inner Base64 token
        // touching the left edge of a continuation chunk may be misaligned mod 4; try shifts 1..3.
        if (isContinuationChunk && innerMatch.index === 0) {
          for (let shift = 1; shift <= 3; shift += 1) {
            if (innerCandidate.length - shift < 24) break;
            if (candidateDecodesToSecret(innerCandidate.slice(shift), depth + 1, budget)) {
              return true;
            }
          }
        }
      }
    }
    return false;
  };

  if (candidate.length <= BASE64_CHUNK_CHARS) {
    return inspectChunk(candidate, false);
  }
  const step = BASE64_CHUNK_CHARS - BASE64_CHUNK_OVERLAP_CHARS;
  for (let offset = 0; offset < candidate.length; offset += step) {
    if (budget.remainingBytes <= 0) return true;
    const sliceEnd = Math.min(candidate.length, offset + BASE64_CHUNK_CHARS);
    // Keep non-final chunks aligned to 4-char Base64 boundaries.
    const alignedEnd =
      sliceEnd < candidate.length ? offset + Math.floor((sliceEnd - offset) / 4) * 4 : sliceEnd;
    if (alignedEnd <= offset) break;
    if (inspectChunk(candidate.slice(offset, alignedEnd), offset > 0)) {
      return true;
    }
    if (sliceEnd >= candidate.length) break;
  }
  return false;
}

function scrubBase64EncodedSecrets(text: string): string {
  if (text.length < 24) return text;
  const budget = { remainingBytes: MAX_BASE64_TOTAL_DECODED_BYTES };
  BASE64_CANDIDATE_RE.lastIndex = 0;
  return text.replace(BASE64_CANDIDATE_RE, (candidate) =>
    candidateDecodesToSecret(candidate, 1, budget) ? REDACTED_SECRET : candidate,
  );
}

function containsBase64EncodedSecret(text: string): boolean {
  if (text.length < 24) return false;
  const budget = { remainingBytes: MAX_BASE64_TOTAL_DECODED_BYTES };
  const re = new RegExp(BASE64_CANDIDATE_RE.source, "g");
  for (;;) {
    const match = re.exec(text);
    if (match === null) return false;
    if (candidateDecodesToSecret(match[0], 1, budget)) {
      return true;
    }
  }
}

function hasLikelyBase64Segment(text: string): boolean {
  if (text.length < 24) return false;
  const re = new RegExp(BASE64_CANDIDATE_RE.source, "g");
  for (;;) {
    const match = re.exec(text);
    if (match === null) return false;
    if (isLikelyBase64Candidate(match[0])) return true;
  }
}

/** Fast prefilter indicating whether text may contain a known secret token, PEM key, JWT, or Base64/Base64URL secret (including unpadded multi-layer). */
export function hasSecretFastPrefilter(text: string): boolean {
  if (text.length === 0) return false;
  return (
    containsAnyKeyword(text, KNOWN_TOKEN_KEYWORDS) ||
    (text.length >= 24 &&
      (containsAnyKeyword(text, BASE64_PHASE_SIGNATURES) || hasLikelyBase64Segment(text)))
  );
}

/** Returns true if text contains any known plaintext or up to 3-layer Base64-encoded secret. */
export function containsKnownSecret(
  text: string,
  options?: { readonly caseInsensitive?: boolean | undefined },
): boolean {
  if (text.length === 0) return false;
  return (
    containsPlaintextKnownSecret(text, options?.caseInsensitive === true) ||
    containsBase64EncodedSecret(text)
  );
}

/** Replaces known plaintext or up to 3-layer Base64-encoded secret tokens with `replacement`. */
export function redactKnownSecrets(
  text: string,
  replacement = REDACTED_SECRET,
  options?: { readonly caseInsensitive?: boolean | undefined },
): string {
  if (text.length === 0) return text;
  const ci = options?.caseInsensitive === true;
  let result = text;
  const hasKeyword = ci
    ? containsAnyKeyword(result.toLowerCase(), KNOWN_TOKEN_KEYWORDS_LOWER)
    : containsAnyKeyword(result, KNOWN_TOKEN_KEYWORDS);
  if (hasKeyword) {
    result = result.replace(PEM_BEGIN_RE, replacement);
    result = result.replace(ci ? KNOWN_TOKEN_CI_RE : KNOWN_TOKEN_RE, replacement);
    if (result.includes("eyJ")) {
      result = result.replace(JWT_RE, replacement);
    }
  }
  if (result.length >= 24) {
    const scrubbedB64 = scrubBase64EncodedSecrets(result);
    result =
      replacement === REDACTED_SECRET
        ? scrubbedB64
        : scrubbedB64.replaceAll(REDACTED_SECRET, replacement);
  }
  return result;
}

const GENERIC_ENTROPY_SECRET_KEYWORDS: ReadonlyArray<string> = [
  "secret",
  "token",
  "password",
  "passwd",
  "apikey",
  "api_key",
  "api-key",
  "access_key",
  "access-key",
  "private_key",
  "private-key",
];

const GENERIC_ENTROPY_ASSIGN_RE =
  /(?:(?<=\\[nrt])|(?<![A-Za-z0-9_-]))((?:[A-Za-z0-9_.-]*(?:secret|token|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*)[ \t]*[:=][ \t]*['"]?)([A-Za-z0-9/+._-]{16,128})(?=['"]?(?:[^A-Za-z0-9/+._-]|$))/gi;

const COMMON_PLACEHOLDER_RE =
  /^(?:example|changeme|placeholder|dummy|sample|test[_-]?|your[_-]?|replace[_-]?me|insert[_-]?here|todo|fixme|none|null|undefined|true|false|redacted|xxx+|000+|123456)/i;

function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = value.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelyHighEntropySecret(value: string): boolean {
  if (shouldSkipValue(value) || value.length < 16) return false;
  if (COMMON_PLACEHOLDER_RE.test(value)) return false;
  return shannonEntropy(value) >= 3.2;
}

function shouldSkipValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length === 0 || ALREADY_REDACTED.has(trimmed);
}

function scrubQueryParams(text: string, regex: RegExp): string {
  return text.replace(regex, (full, prefix: string, value: string) =>
    shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}`,
  );
}

export function scrubUrlQuerySecrets(query: string): string {
  return scrubSecrets(scrubQueryParams(query, BARE_QUERY_SECRET_RE));
}

function* decodedSecretSpans(text: string) {
  for (const pattern of [KNOWN_TOKEN_RE, JWT_RE]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      yield { start: match.index, end: match.index + match[0].length };
    }
  }
  for (const pattern of [
    BEARER_TOKEN_RE,
    URL_USERINFO_SECRET_RE,
    URL_QUERY_SECRET_RE,
    AWS_SECRET_KEY_ASSIGN_RE,
  ]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const value = match[2]!;
      if (shouldSkipValue(value)) continue;
      const start = match.index + match[1]!.length;
      yield { start, end: start + value.length };
    }
  }
  PEM_BEGIN_RE.lastIndex = 0;
  for (const match of text.matchAll(PEM_BEGIN_RE)) {
    const closing = `-----END ${match[1]}-----`;
    const end = text.indexOf(closing, match.index + match[0].length);
    yield { start: match.index, end: end === -1 ? text.length : end + closing.length };
    if (end === -1) break;
  }
}

export function scrubSecrets(text: string, options?: ScrubSecretsOptions): string {
  if (text.length === 0) return text;

  if (options?.structuredOnly === true) {
    return redactStructuredDlp(text, decodedSecretSpans, REDACTED_SECRET, true);
  }
  let result = scrubPemPrivateKeys(text, options?.json === true);
  let lowerCache: string | undefined;
  const getLower = () => (lowerCache ??= result.toLowerCase());

  if (result.includes(":") && containsAnyKeyword(getLower(), SENSITIVE_HEADER_KEYWORDS)) {
    result = result.replace(JSON_HEADER_STRING_RE, (full, prefix: string, value: string) =>
      shouldSkipValue(value) ? full : `${prefix}"${REDACTED_SECRET}"`,
    );

    result = result.replace(
      JSON_HEADER_ARRAY_RE,
      (_full, prefix: string, items: string, suffix: string) => {
        const scrubbedItems = items.replace(JSON_STRING_LITERAL_RE, (itemFull, value: string) =>
          shouldSkipValue(value) ? itemFull : `"${REDACTED_SECRET}"`,
        );
        return `${prefix}${scrubbedItems}${suffix}`;
      },
    );

    result = result.replace(
      ESCAPED_JSON_HEADER_STRING_RE,
      (full, prefix: string, value: string, suffix: string) =>
        shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}${suffix}`,
    );

    result = result.replace(
      RAW_HEADER_LINE_RE,
      (full, name: string, separator: string, value: string) =>
        shouldSkipValue(value) ? full : `${name}${separator}${REDACTED_SECRET}`,
    );
    lowerCache = undefined;
  }

  if (
    result.includes("=") &&
    (result.includes("?") || result.includes("&") || getLower().includes("url.query"))
  ) {
    result = result.replace(JSON_URL_QUERY_STRING_RE, (_full, prefix: string, value: string) => {
      const scrubbed = scrubQueryParams(value, BARE_QUERY_SECRET_RE);
      return `${prefix}"${scrubbed}"`;
    });

    result = scrubQueryParams(result, URL_QUERY_SECRET_RE);
    lowerCache = undefined;
  }

  if (result.includes("://") && result.includes("@")) {
    result = result.replace(
      URL_USERINFO_SECRET_RE,
      (full, prefix: string, password: string, at: string) =>
        shouldSkipValue(password) ? full : `${prefix}${REDACTED_SECRET}${at}`,
    );
    lowerCache = undefined;
  }

  if ((result.includes(":") || result.includes("=")) && getLower().includes("secret")) {
    result = result.replace(AWS_SECRET_KEY_JSON_RE, (full, prefix: string, value: string) =>
      shouldSkipValue(value) ? full : `${prefix}"${REDACTED_SECRET}"`,
    );

    result = result.replace(
      AWS_SECRET_KEY_ESCAPED_JSON_RE,
      (full, prefix: string, value: string, suffix: string) =>
        shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}${suffix}`,
    );

    result = result.replace(AWS_SECRET_KEY_ASSIGN_RE, (full, prefix: string, value: string) =>
      shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}`,
    );
    lowerCache = undefined;
  }

  if (getLower().includes("bearer")) {
    result = result.replace(BEARER_TOKEN_RE, (full, prefix: string, value: string) =>
      shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}`,
    );
  }

  if (containsAnyKeyword(result, KNOWN_TOKEN_KEYWORDS)) {
    result = result.replace(KNOWN_TOKEN_RE, REDACTED_SECRET);
    if (result.includes("eyJ")) {
      result = result.replace(JWT_RE, REDACTED_SECRET);
    }
    lowerCache = undefined;
  }

  if (
    (result.includes(":") || result.includes("=")) &&
    containsAnyKeyword(getLower(), GENERIC_ENTROPY_SECRET_KEYWORDS)
  ) {
    result = result.replace(GENERIC_ENTROPY_ASSIGN_RE, (full, prefix: string, value: string) =>
      !value.includes(REDACTED_SECRET) && isLikelyHighEntropySecret(value)
        ? `${prefix}${REDACTED_SECRET}`
        : full,
    );
  }

  result = scrubBase64EncodedSecrets(result);
  return redactStructuredDlp(result, decodedSecretSpans, REDACTED_SECRET);
}
