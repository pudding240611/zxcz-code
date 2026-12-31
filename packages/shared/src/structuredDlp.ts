interface Span {
  readonly start: number;
  readonly end: number;
}

const MAX_DEPTH = 2;
const MAX_DECODED_CHARS = 512 * 1024;
const ENCODED_SEGMENT =
  /(?<![A-Za-z0-9+/_.%-])(?:[A-Fa-f0-9]{32,}|[A-Za-z0-9+/_-]{24,}={0,2})(?![A-Za-z0-9+/_=%-])/g;
const ESCAPE = /(?:%[0-9a-f]{2})+|\\u[0-9a-f]{4}/gi;
const HEX = /^[a-f0-9]+$/i;

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const CREDIT_ALPHABET = "0123456789ABCDEFGHJKLMNPQRTUWXY";
const CREDIT_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];

function weightedSum(value: string, weights: readonly number[], alphabet: string): number {
  return weights.reduce((sum, weight, index) => sum + weight * alphabet.indexOf(value[index]!), 0);
}

function isNationalId(value: string): boolean {
  if (
    !/^[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX]$/i.test(value)
  ) {
    return false;
  }
  const year = Number(value.slice(6, 10));
  const month = Number(value.slice(10, 12));
  const day = Number(value.slice(12, 14));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    day <= daysInMonth[month - 1]! &&
    "10X98765432"[weightedSum(value, ID_WEIGHTS, "0123456789") % 11] === value[17]!.toUpperCase()
  );
}

function isSocialCreditCode(value: string): boolean {
  return (
    /^[159Y][1239]\d{6}[0-9A-HJ-NP-RTUWXY]{10}$/.test(value) &&
    CREDIT_ALPHABET[(31 - (weightedSum(value, CREDIT_WEIGHTS, CREDIT_ALPHABET) % 31)) % 31] ===
      value[17]
  );
}

function isBankCard(value: string): boolean {
  const digits = value.replace(/[ -]/g, "");
  if (!/^[1-9]\d{12,18}$/.test(digits) || /^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = Number(digits[i]);
    const scaled = (digits.length - 1 - i) % 2 === 0 ? digit : 2 * digit;
    sum += scaled > 9 ? scaled - 9 : scaled;
  }
  return sum % 10 === 0;
}

function* piiSpans(text: string): Iterable<Span> {
  // Han labels can sit directly beside a value. ASCII identifiers and numeric neighbors are excluded.
  const matches =
    /(?<![A-Za-z0-9_+.-])(?:\+86[ -]?1[3-9]\d(?:[ -]?\d{4}){2}|[0-9A-HJ-NP-RTUWXY]{18}|\d(?:[ -]?\d){12,18})(?![A-Za-z0-9_]|\.\d)/gi;
  for (const match of text.matchAll(matches)) {
    const value = match[0];
    const start = match.index;
    const before = text.slice(Math.max(0, start - 32), start);
    const end = start + value.length;
    if (
      value.startsWith("+86") ||
      isNationalId(value) ||
      isSocialCreditCode(value.toUpperCase()) ||
      (/(?:银行卡(?:号)?|卡号|\b(?:bank|credit|debit)[ _-]?card(?:[ _-]?number)?|\bpan)\s*[:：=]?\s*["']?$/i.test(
        before,
      ) &&
        isBankCard(value))
    ) {
      yield { start, end };
    }
  }
}

function decodeSegment(token: string): string[] {
  const candidates: string[] = [];
  if (token.length % 2 === 0 && HEX.test(token)) {
    candidates.push(
      new TextDecoder().decode(
        Uint8Array.from(token.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16)),
      ),
    );
  }
  try {
    const base64 = token.replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    candidates.push(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    // Tokens in ordinary text need not be valid encoded UTF-8.
  }
  return candidates;
}

function* escapeWindows(source: string): Iterable<Span> {
  const context = 256;
  let start = -1;
  let end = -1;
  for (const match of source.matchAll(ESCAPE)) {
    const nextStart = Math.max(0, match.index - context);
    if (start === -1 || nextStart > end) {
      if (start !== -1) yield { start, end };
      start = nextStart;
    }
    end = Math.min(source.length, match.index + match[0].length + context);
  }
  if (start !== -1) yield { start, end };
}

function isJsonContainer(text: string): boolean {
  const start = text.trimStart()[0];
  if (start !== "{" && start !== "[") return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function redactStructuredDlp(
  text: string,
  findSecrets: (decoded: string) => Iterable<Span>,
  replacement: string,
  scanPlainSecrets = false,
): string {
  let encodedRemaining = MAX_DECODED_CHARS;
  let escapedRemaining = MAX_DECODED_CHARS;
  const scan = (source: string, depth: number, decoded: boolean): Span[] => {
    const spans = [...piiSpans(source)];
    if (decoded) spans.push(...findSecrets(source));
    if (depth === MAX_DEPTH) return spans;
    // Bound allocations even when an entire response consists of encoded text.
    for (const match of source.matchAll(ENCODED_SEGMENT)) {
      const token = match[0];
      if (encodedRemaining <= 0) break;
      if (token.length > encodedRemaining) continue;
      encodedRemaining -= token.length;
      if (decodeSegment(token).some((value) => scan(value, depth + 1, true).length !== 0)) {
        spans.push({ start: match.index, end: match.index + token.length });
      }
    }
    for (const window of escapeWindows(source)) {
      if (escapedRemaining <= 0) break;
      const length = window.end - window.start;
      if (length > escapedRemaining) continue;
      escapedRemaining -= length;
      const segment = source.slice(window.start, window.end);
      let cursor = 0;
      let decodedText = "";
      const offsets: Array<{ index: number; start: number; end: number }> = [];
      for (const match of segment.matchAll(ESCAPE)) {
        let value: string;
        try {
          value = match[0].startsWith("%")
            ? decodeURIComponent(match[0])
            : String.fromCharCode(Number.parseInt(match[0].slice(2), 16));
        } catch {
          continue;
        }
        decodedText += segment.slice(cursor, match.index);
        const end = match.index + match[0].length;
        let raw = match.index;
        let decoded = decodedText.length;
        for (const char of value) {
          const codePoint = char.codePointAt(0)!;
          const utf8Bytes =
            codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
          const width = match[0][0] === "%" ? 3 * utf8Bytes : match[0].length;
          for (let index = 0; index < char.length; index++) {
            offsets.push({ index: decoded++, start: raw, end: raw + width });
          }
          raw += width;
        }
        decodedText += value;
        cursor = end;
      }
      if (offsets.length > 0) {
        decodedText += segment.slice(cursor);
        const at = (index: number, end: boolean) => {
          let left = 0;
          let right = offsets.length;
          while (left < right) {
            const middle = (left + right) >>> 1;
            if (offsets[middle]!.index <= index) left = middle + 1;
            else right = middle;
          }
          const previous = offsets[left - 1];
          if (previous === undefined) return index + Number(end);
          if (previous.index === index) return end ? previous.end : previous.start;
          return previous.end + index - previous.index - 1 + Number(end);
        };
        for (const span of scan(decodedText, depth + 1, true)) {
          spans.push({
            start: window.start + at(span.start, false),
            end: window.start + at(span.end - 1, true),
          });
        }
      }
    }
    return spans;
  };

  const redact = (source: string, plainSecrets: boolean) => {
    const spans = scan(source, 0, plainSecrets);
    if (spans.length === 0) return source;
    let result = "";
    let cursor = 0;
    for (const { start, end } of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
      if (end <= cursor) continue;
      if (start >= cursor) result += source.slice(cursor, start) + replacement;
      cursor = end;
    }
    return result + source.slice(cursor);
  };

  if (!isJsonContainer(text)) return redact(text, scanPlainSecrets);
  return text.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) => {
    const quoted = token[0] === '"';
    const value = quoted ? (JSON.parse(token) as string) : token;
    const clean = redact(value, scanPlainSecrets || quoted);
    return clean === value ? token : JSON.stringify(clean);
  });
}
