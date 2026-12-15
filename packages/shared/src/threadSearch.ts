// A typed straight apostrophe finds a curly one: iOS keyboards type "’".
const foldCharacters = (text: string) => text.replace(/ς/g, "σ").replace(/[‘’]/g, "'");

function foldThreadSearchCase(text: string): string {
  const lowered = foldCharacters(text.toLowerCase());
  if (lowered.length === text.length) return lowered;

  let folded = "";
  for (const character of text) {
    // Lowercasing İ adds a combining dot. Drop that expansion to preserve source offsets.
    const loweredCharacter = foldCharacters(character.toLowerCase()).replace("i\u0307", "i");
    folded += loweredCharacter.length === character.length ? loweredCharacter : character;
  }
  return folded;
}

// A shorter Hangul syllable or a letter with fewer accents can be a prefix in decomposed text.
const CHARACTER_CONTINUATION = /[\p{M}\u1160-\u11FF\uD7B0-\uD7FF]/u;
const NON_ASCII = /[\u0080-\u{10FFFF}]/u;
const escapeFindPattern = (text: string) => text.replace(/[\\[\]{}().*+?$^|]/g, "\\$&");

function canonicalFindPattern(foldedQuery: string): RegExp | null {
  if (!NON_ASCII.test(foldedQuery)) return null;
  const composed = foldedQuery.normalize("NFC");
  const decomposed = foldedQuery.normalize("NFD");
  if (foldedQuery === composed && foldedQuery === decomposed) return null;

  const forms = [...new Set([foldedQuery, composed, decomposed])].map(escapeFindPattern);
  return new RegExp("(?:" + forms.join("|") + ")(?!" + CHARACTER_CONTINUATION.source + ")", "gu");
}

function scanThreadSearchOccurrences(
  text: string,
  query: string,
  onMatch?: (offset: number, length: number) => void,
): number {
  if (text.length === 0 || query.length === 0) return 0;

  const foldedText = foldThreadSearchCase(text);
  const foldedQuery = foldThreadSearchCase(query);
  const pattern = canonicalFindPattern(foldedQuery);
  let count = 0;
  if (pattern !== null) {
    for (const match of foldedText.matchAll(pattern)) {
      onMatch?.(match.index, match[0].length);
      count++;
    }
    return count;
  }

  let cursor = 0;

  while (cursor <= foldedText.length - foldedQuery.length) {
    const offset = foldedText.indexOf(foldedQuery, cursor);
    if (offset === -1) break;
    const end = offset + foldedQuery.length;
    if (
      foldedText.charCodeAt(end) > 0x7f &&
      CHARACTER_CONTINUATION.test(String.fromCodePoint(foldedText.codePointAt(end)!))
    ) {
      cursor = offset + 1;
      continue;
    }
    onMatch?.(offset, foldedQuery.length);
    count += 1;
    cursor = end;
  }
  return count;
}

export function countThreadSearchOccurrences(text: string, query: string): number {
  return scanThreadSearchOccurrences(text, query);
}

export function findThreadSearchOccurrences(text: string, query: string): number[] {
  const offsets: number[] = [];
  scanThreadSearchOccurrences(text, query, (offset) => offsets.push(offset));
  return offsets;
}

export function forEachThreadSearchOccurrence(
  text: string,
  query: string,
  onMatch: (offset: number, length: number) => void,
): void {
  scanThreadSearchOccurrences(text, query, onMatch);
}
