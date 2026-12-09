const MIN_HUB_PORT = 1024;
const MAX_HUB_PORT = 65535;
const DIGITS_ONLY = /^\d+$/;

export function parseWebCodexHubPort(raw: string): number | null {
  const trimmed = raw.trim();
  if (!DIGITS_ONLY.test(trimmed)) return null;
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < MIN_HUB_PORT || port > MAX_HUB_PORT) {
    return null;
  }
  return port;
}
