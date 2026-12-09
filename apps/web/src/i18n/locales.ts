import { resolveLocale } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

/** Explicit workspace/app language only: never sniff browser or client OS locales. */
export function resolveWebLocaleSelection(language: string, serverLanguage?: string | null) {
  const candidates =
    serverLanguage && SUPPORTED_LOCALES.includes(serverLanguage) ? [serverLanguage] : [];
  const catalogLocale = resolveLocale(language, candidates, SUPPORTED_LOCALES, DEFAULT_LOCALE);
  return { catalogLocale, formattingLocale: catalogLocale };
}
