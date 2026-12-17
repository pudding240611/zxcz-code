/** Prefer a nonblank zxcz setting without trimming significant characters from either value. */
export function preferredZxczEnvValue(
  current: string | undefined,
  legacy: string | undefined,
): string | undefined {
  if (current !== undefined && current.trim() !== "") return current;
  if (legacy !== undefined && legacy.trim() !== "") return legacy;
  return undefined;
}
