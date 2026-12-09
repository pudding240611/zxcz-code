import { isPublicFaviconHost } from "./hostClassification.ts";

export type HostBadgeTone = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface HostBadge {
  readonly letter: string;
  readonly tone: HostBadgeTone;
  readonly hostname: string;
}

const HOST_BADGE_TONE_COUNT = 8;
const MAX_INLINE_IMAGE_URL_LENGTH = 128 * 1024;

function hashHostname(hostname: string): HostBadgeTone {
  let hash = 2_166_136_261;
  for (let index = 0; index < hostname.length; index += 1) {
    hash ^= hostname.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return ((hash >>> 0) % HOST_BADGE_TONE_COUNT) as HostBadgeTone;
}

function normalizeDisplayHostname(rawHostname: string): string {
  const lower = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  return lower.startsWith("www.") && lower.length > 4 ? lower.slice(4) : lower;
}

/** Deterministic local badge derived from a public hostname; performs no network request. */
export function hostBadgeForOrigin(rawUrl: string | null | undefined): HostBadge | null {
  if (!rawUrl || rawUrl.length > 4096) return null;
  try {
    const url = new URL(rawUrl);
    if (!url.hostname) return null;
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!isPublicFaviconHost(url.hostname)) return null;
    const hostname = normalizeDisplayHostname(url.hostname);
    const match = /[a-z0-9]/i.exec(hostname);
    if (!match) return null;
    return {
      letter: match[0].toUpperCase(),
      tone: hashHostname(hostname),
      hostname,
    };
  } catch {
    return null;
  }
}

/** Accepts only inline data:image/ URLs so rendering never issues an outbound network request. */
export function localInlineImageUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || rawUrl.length > MAX_INLINE_IMAGE_URL_LENGTH) return null;
  const trimmed = rawUrl.trim();
  if (!/^data:image\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "data:" ? url.href : null;
  } catch {
    return null;
  }
}

export function toolActivityFaviconUrl(
  icon: {
    readonly pageUrl: string;
    readonly faviconUrl?: string | undefined;
    readonly faviconUrlDark?: string | undefined;
  },
  appearance: "light" | "dark",
): string | null {
  if (appearance === "dark") {
    return localInlineImageUrl(icon.faviconUrlDark) ?? localInlineImageUrl(icon.faviconUrl);
  }
  return localInlineImageUrl(icon.faviconUrl);
}
