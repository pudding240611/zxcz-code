import type { APIRoute } from "astro";
import { FILE_URL } from "../../lib/site";

export const GET: APIRoute = ({ site }) => {
  const policy = FILE_URL + "SECURITY.md";
  const lines = [
    `Contact: ${policy}`,
    `Policy: ${policy}`,
    ...(site ? [`Canonical: ${new URL("/.well-known/security.txt", site).href}`] : []),
    `Expires: ${new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString()}`,
    "",
  ];
  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
