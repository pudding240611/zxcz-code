export const REDACTED_SECRET = "[redacted-secret]";

export interface ScrubSecretsOptions {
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
  "x-api-key",
  "x-auth-token",
  "x-session-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
] as const;

const SENSITIVE_HEADER_SET = new Set<string>(SENSITIVE_HEADER_NAMES);
const SENSITIVE_HEADER_GROUP = SENSITIVE_HEADER_NAMES.join("|");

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

const PEM_BEGIN_RE = /-----BEGIN ((?:[A-Z0-9]+ ){0,6}PRIVATE KEY(?: BLOCK)?)-----/g;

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

const URL_USERINFO_SECRET_RE = /((?:https?|wss?):\/\/[^/@"'\s\\:]+:)([^/@"'\s\\]+)(@)/gi;

const BEARER_TOKEN_RE =
  /(?:(?<=\\[nrt])|(?<![A-Za-z0-9_-]))(Bearer(?:[ \t]|\\t)+)([A-Za-z0-9._~+/-]{16,}=*)/gi;

const WEBCODEX_TOKEN_SUFFIX_PATTERN = "[A-Za-z0-9._-]{7,}[A-Za-z0-9_-]";

export const WEBCODEX_PAT_TOKEN_RE = new RegExp(
  `(?:(?<=\\\\[nrt])|(?<![A-Za-z0-9_-]))wc_pat_${WEBCODEX_TOKEN_SUFFIX_PATTERN}(?![A-Za-z0-9_-])`,
);

export const WEBCODEX_PAIR_TOKEN_RE = new RegExp(
  `(?:(?<=\\\\[nrt])|(?<![A-Za-z0-9_-]))wc_pair_${WEBCODEX_TOKEN_SUFFIX_PATTERN}(?![A-Za-z0-9_-])`,
);

const KNOWN_TOKEN_RE = new RegExp(
  `(?:(?<=\\\\[nrt])|(?<![A-Za-z0-9_-]))(?:sk-(?:proj-|svcacct-|admin-|ant-(?:api\\d+-)?)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bpasr]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|wc_(?:pat|pair|agent)_${WEBCODEX_TOKEN_SUFFIX_PATTERN}|AIza[A-Za-z0-9_-]{35}|xai-[A-Za-z0-9]{16,128})(?![A-Za-z0-9_-])`,
  "g",
);

const AWS_SECRET_KEY_JSON_RE =
  /("(?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)"[ \t]*:[ \t]*)"([A-Za-z0-9/+=_-]{20,80})"/gi;

const AWS_SECRET_KEY_ESCAPED_JSON_RE =
  /(\\"(?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)\\"[ \t]*:[ \t]*\\")([A-Za-z0-9/+=_-]{20,80})(\\")/gi;

const AWS_SECRET_KEY_ASSIGN_RE =
  /(?:(?<=\\[nrt])|(?<![A-Za-z0-9_-]))((?:aws[_-]?secret(?:[_-]?access)?[_-]?key|awsSecretAccessKey|secret[_-]?access[_-]?key|secretAccessKey)[ \t]*[:=][ \t]*['"]?)([A-Za-z0-9/+=_-]{20,80})(?=['"]?(?:[^A-Za-z0-9/+=_-]|$))/gi;

const JWT_RE =
  /(?:(?<=\\[nrt])|(?<![A-Za-z0-9_.-]))eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;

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

export function scrubSecrets(text: string, options?: ScrubSecretsOptions): string {
  if (text.length === 0) return text;

  let result = scrubPemPrivateKeys(text, options?.json === true);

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

  result = result.replace(JSON_URL_QUERY_STRING_RE, (_full, prefix: string, value: string) => {
    const scrubbed = scrubQueryParams(value, BARE_QUERY_SECRET_RE);
    return `${prefix}"${scrubbed}"`;
  });

  result = scrubQueryParams(result, URL_QUERY_SECRET_RE);

  result = result.replace(
    URL_USERINFO_SECRET_RE,
    (full, prefix: string, password: string, at: string) =>
      shouldSkipValue(password) ? full : `${prefix}${REDACTED_SECRET}${at}`,
  );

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

  result = result.replace(BEARER_TOKEN_RE, (full, prefix: string, value: string) =>
    shouldSkipValue(value) ? full : `${prefix}${REDACTED_SECRET}`,
  );
  result = result.replace(KNOWN_TOKEN_RE, REDACTED_SECRET);
  result = result.replace(JWT_RE, REDACTED_SECRET);

  return result;
}
