/**
 * Lightweight single-pass JSON ambiguity pre-scanner (inspired by toolhive json_ambiguity
 * and pipelock dupkey/walker): rejects objects with duplicate keys, case-folded key
 * collisions, or NUL bytes in keys before JSON.parse runs.
 */
export function assertUnambiguousJson(text: string): void {
  const stack: Array<
    { kind: "object"; expectKey: boolean; keys: Set<string> } | { kind: "array" }
  > = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text.charCodeAt(i);
    // Skip JSON whitespace (space, tab, LF, CR)
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i += 1;
      continue;
    }
    if (ch === 0x7b) {
      // '{'
      stack.push({ kind: "object", expectKey: true, keys: new Set() });
      i += 1;
      continue;
    }
    if (ch === 0x7d) {
      // '}'
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === 0x5b) {
      // '['
      stack.push({ kind: "array" });
      i += 1;
      continue;
    }
    if (ch === 0x5d) {
      // ']'
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === 0x2c) {
      // ','
      const top = stack.at(-1);
      if (top?.kind === "object") top.expectKey = true;
      i += 1;
      continue;
    }
    if (ch === 0x3a) {
      // ':'
      const top = stack.at(-1);
      if (top?.kind === "object") top.expectKey = false;
      i += 1;
      continue;
    }
    if (ch === 0x22) {
      // '"'
      const start = i;
      i += 1;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 0x5c) {
          // '\\'
          i += 2;
          continue;
        }
        if (c === 0x22) {
          i += 1;
          break;
        }
        i += 1;
      }
      const top = stack.at(-1);
      if (top?.kind === "object" && top.expectKey) {
        const rawToken = text.slice(start, i);
        const decoded = JSON.parse(rawToken) as string;
        if (decoded.includes("\u0000")) {
          throw new SyntaxError("Ambiguous JSON: object key contains NUL byte.");
        }
        const folded = decoded.toLowerCase();
        if (top.keys.has(folded)) {
          throw new SyntaxError(`Ambiguous JSON: duplicate or case-colliding key '${decoded}'.`);
        }
        top.keys.add(folded);
        top.expectKey = false;
      }
      continue;
    }
    i += 1;
  }
}
