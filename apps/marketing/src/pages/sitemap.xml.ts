import type { APIRoute } from "astro";
import { LOCALES, LOCALIZED_PATHS, localizedHref } from "../i18n/locales";

export const GET: APIRoute = ({ site }) => {
  const paths = [
    ...LOCALES.flatMap(({ code }) => LOCALIZED_PATHS.map((path) => localizedHref(code, path))),
    "/legal",
    "/privacy-policy",
    "/terms-of-service",
    "/security-policy",
  ];
  // Sitemap locations must be absolute; local source builds have no published origin.
  const entries = site
    ? paths.map((path) => `  <url><loc>${new URL(path, site).href}</loc></url>`).join("\n")
    : "";
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`,
    { headers: { "Content-Type": "application/xml; charset=utf-8" } },
  );
};
