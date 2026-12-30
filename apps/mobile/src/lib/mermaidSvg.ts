const ALLOWED_NATIVE_SVG_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "marker",
  "clippath",
  "mask",
  "pattern",
  "lineargradient",
  "radialgradient",
  "stop",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "title",
  "desc",
]);

const FORBIDDEN_NATIVE_SVG_ATTRS = new Set(["style", "href", "xlink:href", "src", "srcset"]);
const SAFE_NATIVE_STYLE_PROPS = new Set([
  "rx",
  "ry",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-opacity",
  "opacity",
  "font-size",
  "font-family",
  "font-weight",
  "font-style",
  "letter-spacing",
  "word-spacing",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "visibility",
  "display",
  "color",
]);

const EXTERNAL_URL_FUNC_PATTERN = /url\s*\(\s*['"]?\s*(?!#)/i;
const EXTERNAL_SCHEME_PATTERN = /(?:^|[\s,(;'"])(?:https?:|\/\/|data:|javascript:|vbscript:)/i;

/** Linear check for external URI references or CSS imports that could leak client IP. */
export function hasExternalNativeSvgReference(value: string): boolean {
  const normalized = value.replace(/[\u0000-\u0020]+/g, " ").trim();
  if (normalized.length === 0) return false;
  if (/@import\b/i.test(normalized) || /expression\s*\(/i.test(normalized)) return true;
  if (EXTERNAL_URL_FUNC_PATTERN.test(normalized)) return true;
  return EXTERNAL_SCHEME_PATTERN.test(normalized);
}

/**
 * Offline allowlist sanitizer for native SVG rendering. Strips disallowed tags (including
 * `script`, `foreignObject`, `feImage`, `image`, `a`, `style`), forbidden attributes (`style`,
 * `href`, `xlink:href`, `src`, `srcset`, `on*`), and any external `url(...)` / scheme references.
 */
export function sanitizeMermaidSvgForNative(svg: string): string {
  const output: string[] = [];
  let cursor = 0;
  const skipStack: string[] = [];

  while (cursor < svg.length) {
    const open = svg.indexOf("<", cursor);
    if (open === -1) {
      if (skipStack.length === 0) output.push(svg.slice(cursor));
      break;
    }
    if (open > cursor && skipStack.length === 0) {
      output.push(svg.slice(cursor, open));
    }
    if (svg.startsWith("<!--", open)) {
      const endComment = svg.indexOf("-->", open + 4);
      cursor = endComment === -1 ? svg.length : endComment + 3;
      continue;
    }
    if (svg.startsWith("<!", open) || svg.startsWith("<?", open)) {
      const endDecl = svg.indexOf(">", open + 2);
      cursor = endDecl === -1 ? svg.length : endDecl + 1;
      continue;
    }
    const close = findTagClose(svg, open + 1);
    if (close === -1) break;
    const rawTag = svg.slice(open + 1, close).trim();
    cursor = close + 1;
    if (rawTag.length === 0) continue;

    if (rawTag.startsWith("/")) {
      const closingName = rawTag.slice(1).trim().toLowerCase();
      if (skipStack.length > 0) {
        if (skipStack[skipStack.length - 1] === closingName) skipStack.pop();
      } else if (ALLOWED_NATIVE_SVG_TAGS.has(closingName)) {
        output.push(`</${rawTag.slice(1).trim()}>`);
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const inner = selfClosing ? rawTag.slice(0, -1).trimEnd() : rawTag;
    const nameMatch = /^([A-Za-z_][\w:.-]*)/.exec(inner);
    if (!nameMatch) continue;
    const rawName = nameMatch[1]!;
    const lowerName = rawName.toLowerCase();

    if (skipStack.length > 0) {
      if (!selfClosing) skipStack.push(lowerName);
      continue;
    }
    if (!ALLOWED_NATIVE_SVG_TAGS.has(lowerName)) {
      if (!selfClosing) skipStack.push(lowerName);
      continue;
    }

    const attrPart = inner.slice(rawName.length);
    const safeAttrs = sanitizeTagAttributes(attrPart);
    output.push(`<${rawName}${safeAttrs}${selfClosing ? "/>" : ">"}`);
  }

  return output.join("");
}

function findTagClose(source: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function sanitizeTagAttributes(attrSource: string): string {
  const attrs: string[] = [];
  const attrPattern = /\s([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of attrSource.matchAll(attrPattern)) {
    const name = match[1]!;
    const value = match[2] ?? match[3] ?? "";
    const lower = name.toLowerCase();
    if (lower.startsWith("on") || FORBIDDEN_NATIVE_SVG_ATTRS.has(lower)) continue;
    if (lower !== "xmlns" && hasExternalNativeSvgReference(value)) continue;
    if (lower === "xmlns" && value !== "http://www.w3.org/2000/svg") continue;
    attrs.push(` ${name}="${value}"`);
  }
  return attrs.join("");
}

/**
 * react-native-svg applies neither the CSS custom properties Pele colors with
 * nor CSS-only geometry such as `rx` in a style, so both become attributes.
 * `theme` sets `--pele-*` values; the rest keep Pele's fallbacks.
 */
export function mermaidSvgForNative(svg: string, theme: Readonly<Record<string, string>>): string {
  const rootTag = /^<svg\b[^>]*>/.exec(svg)?.[0];
  if (!rootTag) return sanitizeMermaidSvgForNative(svg);
  const declared = styleDeclarations(/\sstyle="([^"]*)"/.exec(rootTag)?.[1] ?? "");
  const resolve = (value: string, depth = 0): string =>
    depth > 8
      ? value
      : value.replace(
          /var\((--[\w-]+)(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g,
          (_match, name: string, fallback: string | undefined) =>
            resolve(theme[name] ?? declared.get(name) ?? fallback ?? "", depth + 1),
        );

  const fontSize = /(\d+(?:\.\d+)?)px/.exec(declared.get("font") ?? "")?.[1] ?? "16";
  const resolvedFontFamily = resolve(declared.get("font-family") ?? "sans-serif").replaceAll(
    '"',
    "'",
  );
  const fontFamily = hasExternalNativeSvgReference(resolvedFontFamily)
    ? "sans-serif"
    : resolvedFontFamily;
  const root = resolve(rootTag.replace(/\sstyle="[^"]*"/, "")).replace(
    />$/,
    ` font-family="${fontFamily}" font-size="${fontSize}">`,
  );
  const body = svg.slice(rootTag.length).replace(/\sstyle="([^"]*)"/g, (_match, style: string) =>
    [...styleDeclarations(style)]
      .filter(([name]) => SAFE_NATIVE_STYLE_PROPS.has(name.toLowerCase()))
      .map(([name, value]) => {
        const resolved = resolve(value).replace(/^(-?[\d.]+)px$/, "$1");
        return hasExternalNativeSvgReference(resolved) ? "" : ` ${name}="${resolved}"`;
      })
      .join(""),
  );
  // Attribute values only: a label's text can itself read `var(--…)`.
  const expanded =
    root +
    body.replace(
      /(\s[\w:-]+=")([^"]*)"/g,
      (_match, prefix: string, value: string) => `${prefix}${resolve(value)}"`,
    );
  return sanitizeMermaidSvgForNative(expanded);
}

/** Fills the diagram's viewBox, so an exported image reads on any background. */
export function withDiagramBackground(svg: string, color: string): string {
  const rootTag = /^<svg\b[^>]*>/.exec(svg)?.[0];
  const box = /\sviewBox="([^"]*)"/
    .exec(rootTag ?? "")?.[1]
    ?.trim()
    .split(/[\s,]+/);
  if (!rootTag || box?.length !== 4) return svg;
  const [x, y, width, height] = box;
  return `${rootTag}<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${color}"/>${svg.slice(rootTag.length)}`;
}

function styleDeclarations(style: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon > 0) {
      declarations.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim());
    }
  }
  return declarations;
}
